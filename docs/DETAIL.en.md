# Task alerts

When a long turn runs on while you step away, this plugin calls you back.

## When it notifies

| Moment | Notification title |
| --- | --- |
| A turn finishes normally | Task finished |
| A turn fails | Task failed (with the reason in the body) |
| The agent stops to ask a question | Question for you |
| The agent stops for tool authorization | Needs approval |
| The agent stops for plan review | Needs plan review |

The body carries the session title, for example "Refactor login finished its turn". Clicking a notification opens and focuses that session. Every alert reuses the same notification slot, so a new one replaces the previous one — that is what keeps delivery working on Windows, where a per-session tag exhausts the OS notification channels as sessions accumulate and later toasts are dropped silently.

## When it stays silent

- **Fast turns under 8 seconds by default.** A quick question is not worth a toast.
- **(Optional) The session you are already looking at.** `silentWhenFocused` is off by default; turn it on to suppress the alert when the window is in the foreground and the session is the one in front of you.
- **Subagent turns.** They run inside a session you chose; their completion does not need its own notification.
- **State that already existed when the page opened.** Refreshing does not replay a pending question.
- The same wait does not notify twice because of window switches or re-renders; a genuinely new request does.

## Tune the thresholds

Thresholds live in the bundle's `cordis.patch.yml`:

```yaml
config:
  minSeconds: 8            # turns shorter than this stay silent; 0 = every turn (0–3600)
  lingerSeconds: 20        # banner hold time in seconds (3–600)
  silentOnFinish: false    # true = only notify about waits
  silentWhenFocused: false # true = stay quiet while you watch that session
  language: zh             # toast language: zh / en, or auto to follow the UI
  remindAfterSeconds: 0    # re-alert once after this many seconds (0 = off)
  quietHours: ''           # silent range, e.g. 23:00-07:30
  mutedSessions: []        # session ids or prefixes that never notify
  showDuration: true       # include the turn duration on completion
  inAppFallback: true      # show an in-app banner if the desktop notification fails
  sound: true              # play a chime with the alert
```

A profile row that overrides this config replaces the whole block, so restate every key you want to keep. Restart DSH after editing. A misspelled key produces a warning in the Host log.

## Duration and waiting

Completion toasts include how long the turn ran ("12m 34s"). The clock starts only for turns this plugin actually saw begin; a turn already running at page load is reported as long without guessing a duration.

With `remindAfterSeconds` greater than zero, a wait that stays unanswered sends **one** follow-up reminder, never a repeating loop.

## In-app fallback

When a desktop notification cannot be raised at all (permission denied, no notification capability), `inAppFallback` shows a banner inside DSH that opens the session on click. When the desktop notification works, no second popup appears.

`quietHours` suppresses the desktop notification and sound, but the in-app banner still shows, so an overnight task leaves a trace inside DSH.

## Language

The default is **Chinese**, independent of the DSH interface and the operating system locale, so a toast reads the same on Windows and macOS. Set `language` to `en` for English, or `auto` to follow the interface: unknown interface locales fall back to English.

## Prerequisites

Operating-system notification permission must be granted. On Windows, Focus Assist or a disabled DSH notification setting can swallow banners; on macOS, allow DSH under System Settings → Notifications. The plugin asks for permission at startup and again on your first click if the browser ignored the unprompted request; an alert raised while permission is still `default` is sent immediately rather than queued, so it is never held forever waiting for a grant that may never come.

## Known limitations

- **No notification while the DSH window is fully closed** — notifications come from the window process. Minimizing or covering the window is fine.
- There is no visual settings form; thresholds are edited in `cordis.patch.yml`.
