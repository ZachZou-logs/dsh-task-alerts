# Task alerts

[![CI](https://github.com/ZachZou-logs/dsh-task-alerts/actions/workflows/ci.yml/badge.svg)](https://github.com/ZachZou-logs/dsh-task-alerts/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

English | [中文](README.md)

When you run a long task in DeepSeek Harness (DSH), you cannot see its state: when it finishes, whether it failed, or whether it has stopped on a question or an approval, only becomes visible after switching back to the DSH window. Staying responsive therefore means checking that window over and over. dsh-task-alerts is built for this: it sends one desktop notification when the task finishes, fails, or needs you to step in, and the rest of the time you can leave the DSH page instead of watching it.

Verified on both Windows and macOS. Install it and it works out of the box.

## Platform support

| Platform | Status |
| --- | --- |
| Windows | ✅ Tested on Windows 11 + DSH desktop |
| macOS | ✅ Tested on DSH desktop |

Every part of the plugin uses only standard window APIs (`Notification`, `setTimeout`): no `process.platform` branches, no shell calls, no native binaries. The DSH desktop app is Electron on both Windows and macOS, so one code base runs on both. A Linux build, if one exists, would be Electron as well and should work, but nobody has confirmed it yet — feedback in the Issues is welcome.

## When it notifies

| Moment | Title |
| --- | --- |
| A turn finishes | ✅ Task finished |
| A turn fails | ❌ Task failed |
| The agent asks you a question | ❓ Question for you |
| A tool call needs approval | 🔐 Needs approval |
| A plan needs review | 📋 Needs plan review |
| Anything else needing you | ⏳ Needs your input |

The body uses two lines: the session title, then the detail for this alert.

```
✅ Task finished
Task: Refactor the login module
Took: 12m 34s
```

A failure swaps the second line for the reason, a wait swaps it for its state. When no title is available it falls back to the first 8 characters of the session ID. Clicking the notification or banner opens that session.

The emoji are ordinary text characters, so Windows and macOS render them identically — unlike the notification icon, which each platform controls itself.

## Where the alert appears

| Your state | Form |
| --- | --- |
| Looking at DSH | In-app banner (upper middle) |
| DSH in the background, minimised or covered | System notification |
| Quiet hours | In-app banner only |

This rule is **identical** on Windows and macOS. The foreground prefers the banner because macOS will not show a banner for a notification posted by the frontmost application — it files it silently into Notification Center, leaving the banner as the only visible channel. In the background it is the other way round: the banner cannot be seen and the system notification can.

The banner is tinted by kind: green for a finished turn, red for a failure, amber for waits and approvals.

## When it stays silent

- **Turns that finish within 8 seconds by default** — asking "what does this function do" should not raise a toast. Notifications that wait for you are not subject to this threshold and appear however short the turn was.
- **(Optional) the session you are already watching** — `silentWhenFocused` is **off** by default. Turned on, a toast is suppressed when the window is foregrounded, focused, and showing that very session.
- **Subagent turns** — a subagent runs inside the session you asked for; its completion does not deserve its own toast.
- **Whatever already existed when the page opened** — reloading does not replay questions that have been waiting for minutes.
- The same wait does not notify again when you switch windows or a row re-renders; a **new** request (another approval, a fresh question) still does.
- One turn notifies once. A session-list refresh may briefly show a finished turn as running again; that is not a new turn and raises nothing.
- A turn that stops to ask you something produces **one** "needs your input" alert, not a follow-up "finished" — it is a hand-off, not a completion.
- The notification language comes from `language` (Chinese by default), independent of both the interface language and the operating system language.

## Configuration

Settings live in the bundled `cordis.patch.yml`; restart DSH after editing:

```yaml
- insert:
    - id: task-alerts
      name: 'dsh-task-alerts'
      config:
        minSeconds: 8            # stay silent below this many seconds; 0 = always (0–3600)
        lingerSeconds: 60        # how long the in-app banner stays (3–600); desktop notifications are unaffected
        silentOnFinish: false    # true = only notify for waits that need you
        silentWhenFocused: false # true = stay silent for the session you are watching
        language: zh             # notification language: zh / en, or auto to follow the UI
        remindAfterSeconds: 0    # re-alert once after this long unanswered (0 = never)
        quietHours: ''           # e.g. 23:00-07:30; empty disables it
        mutedSessions: []        # session ids (or prefixes) that never notify
        showDuration: true       # append how long the turn ran
        inAppFallback: true      # show an in-app banner when the desktop one cannot be raised
        sound: true              # play a chime
```

### What's new

**Completion duration**: the body reads "Refactor the login module — finished in 12m 34s". A turn that began before the page opened reports no duration rather than guessing one.

**Escalation reminder**: with `remindAfterSeconds` above zero, a wait that stays unanswered that long raises **one** more notification. This covers a first banner you never saw without turning into a repeating nag.

**In-app fallback**: when a desktop notification cannot be raised at all — a refused permission, no notification support — `inAppFallback` shows a banner at the top of the DSH window instead. Clicking it opens the session. It stays out of the way when the desktop notification works, so one event never produces two popups.

**Quiet hours and per-session muting**: `quietHours` suppresses the desktop banner on local time (ranges wrapping past midnight such as `23:00-07:30` work), but the **in-app banner still appears**, so an overnight run leaves a trace. `mutedSessions` accepts a full id or a prefix.

### Notification language

`language` defaults to `zh` (Chinese) and does **not** follow the interface language, so toasts stay Chinese even when the DSH interface, or the Windows / macOS system language, is English — the same on both platforms. Set `en` for English toasts, or `auto` to follow the DSH locale.

A misspelled field is not silently ignored: the Host log carries an `unknown config key` warning.

## Install

**Local directory**: DSH → Settings → Plugins → Add plugin, and pick this directory.

**From GitHub**:

```sh
dsh plugin --profile <your profile> add https://github.com/ZachZou-logs/dsh-task-alerts
```

## Requirements

OS notification permission must be granted. On Windows, Focus Assist or a disabled DSH notification setting swallows the banner. On macOS, allow DSH under System Settings → Notifications the first time.

## Known limitations

- **No notification when the DSH window is fully closed** — the window process is the sender. Minimized or covered windows work fine.
- **On macOS a minimized window may delay the alert** — a hidden page has its timers throttled. The main path avoids this (a hidden page decides immediately), but a few seconds of delay remains possible in edge cases.
- **Only the newest alert stays in the notification center** — every alert reuses the same notification slot. When several turns end close together, the center shows the last one; each alert still surfaces on screen the moment it is raised.
- **The system notification icon cannot be customised** — macOS forces the application's own icon, which no web API can override. The emoji in the title is the cross-platform answer.
- No visual settings form; change thresholds in `cordis.patch.yml`.

## Development

```sh
npm test      # Host config resolution + Client behaviour (real client.js in a vm sandbox)
npm run check # syntax check + tests
```

`index.js` is the Host half (config resolution + a Remote endpoint publishing the resolved settings). `client.js` is the browser half (session-status watcher + desktop notification). `client.js` is loaded as-is through `window.__ModuleLoader__.load`, so it must stay a plain IIFE-style script rather than an ES module — which is also why the tests load the real file in a `vm` sandbox instead of importing a copy.

The settings path is "Host resolves → Typert Remote endpoint → Client `$mount` reads it": `index.js` attaches the `typertRemote` binding the Gateway requires to the Service it provides, and `client.js` mounts with a descriptor naming both its `service` and its `result` codec. Dropping a field on either side fails the suite.

CI runs on Node 20 / 22 / 24: manifest validation, syntax check, the test suite, and an `npm pack` file-list check.

## License

[MIT](LICENSE)
