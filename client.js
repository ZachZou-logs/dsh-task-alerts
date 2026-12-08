/**
 * Task alerts — Client half.
 *
 * Watches the Harness session status source and raises a desktop notification
 * when a long turn finishes, fails, or stops to ask the user something.
 *
 * Thresholds come from the plugin row config (see index.js), read once through
 * the `taskAlerts` Remote endpoint. The notification itself uses the standard
 * Notification API of the DSH window, which works on Windows and macOS without
 * any native helper, shell command, or binary.
 */
window.__ModuleLoader__.load({
  id: 'dsh-task-alerts',
  factory(require) {
    /**
     * This build's version, repeated here so a running page can say which one
     * it loaded. A test keeps it in step with package.json.
     */
    const VERSION = '0.1.2'

    /** Language used when the Host names none; mirrors the Host default. */
    const DEFAULT_LANGUAGE = 'zh'

    /** Fallbacks used until (or when) the configured values cannot be read. */
    const FALLBACK = Object.freeze({
      minSeconds: 8,
      lingerSeconds: 60,
      silentOnFinish: false,
      silentWhenFocused: false,
      language: DEFAULT_LANGUAGE,
      remindAfterSeconds: 0,
      quietHours: '',
      mutedSessions: [],
      showDuration: true,
      inAppFallback: true,
      sound: true,
    })

    /** Locale namespace for every visible string this plugin shows. */
    const NS = 'taskAlerts'

    /** Copy for the two shipped languages; the shared locale service resolves it. */
    const messages = {
      zh: {
        done: '✅ 任务完成',
        failed: '❌ 任务失败',
        question: '❓ 等待你的回答',
        approval: '🔐 需要你的授权',
        plan: '📋 等待方案确认',
        other: '⏳ 需要你处理',
        stillWaiting: '⏳ 还在等你处理',
        bodyDone: '任务：{title}\n用时：{duration}',
        bodyDoneNoTime: '任务：{title}',
        bodyWaiting: '任务：{title}\n状态：等待你确认',
        bodyWaitingSince: '任务：{title}\n状态：等待你确认，已等待 {duration}',
        bodyFailed: '任务：{title}\n原因：{reason}',
        unknownTitle: '会话 {id}',
        durationSeconds: '{n} 秒',
        durationMinutes: '{n} 分 {s} 秒',
        durationHours: '{h} 小时 {m} 分',
        inAppHeading: '任务提醒',
      },
      en: {
        done: '✅ Task finished',
        failed: '❌ Task failed',
        question: '❓ Question for you',
        approval: '🔐 Needs approval',
        plan: '📋 Needs plan review',
        other: '⏳ Needs your input',
        stillWaiting: '⏳ Still waiting for you',
        bodyDone: 'Task: {title}\nTook: {duration}',
        bodyDoneNoTime: 'Task: {title}',
        bodyWaiting: 'Task: {title}\nStatus: waiting for you',
        bodyWaitingSince: 'Task: {title}\nStatus: waiting for you ({duration})',
        bodyFailed: 'Task: {title}\nReason: {reason}',
        unknownTitle: 'Session {id}',
        durationSeconds: '{n}s',
        durationMinutes: '{n}m {s}s',
        durationHours: '{h}h {m}m',
        inAppHeading: 'Task alert',
      },
    }

    /** Pending-interaction kinds that map to a distinct heading. */
    const PENDING_KIND = {
      question: 'question',
      approval: 'approval',
      plan: 'plan',
      'plan-review': 'plan',
    }

    /** Longest session title carried into a notification body. */
    const TITLE_LIMIT = 80
    /** Longest failure reason carried into a notification body. */
    const REASON_LIMIT = 140
    /** Chime intervals: a rising pair reads as "done", a flat pair as "waiting". */
    const CHIME = Object.freeze({
      done: [784, 1047],
      waiting: [880, 880],
      failed: [523, 392],
    })
    /** How often the escalation sweep re-checks outstanding waits. */
    const ESCALATE_TICK_MS = 30_000
    /**
     * How long a finished turn waits before announcing, so a hand-off that
     * caused it can claim the turn first.
     *
     * The status snapshot is batched per animation frame, so the pending
     * interaction can trail the `running: false` event by a frame or two.
     */
    const HANDOFF_GRACE_MS = 400
    /**
     * Timers that retire a raised toast after it has lingered.
     *
     * Factory-scoped because `notify` schedules them but the install disposer
     * must be able to cancel whatever is still pending on reload.
     */
    const deliveryWatches = new Set()

    /**
     * Clamp one line of text to a readable length.
     * @param value - raw text.
     * @param limit - maximum kept characters.
     * @returns the trimmed, clamped text.
     */
    function clip(value, limit) {
      const text = String(value ?? '').trim().replace(/\s+/g, ' ')
      return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
    }

    /**
     * Read the identity of a pending interaction, if any.
     * @param status - one session status row.
     * @returns the interaction identity, or undefined when nothing is pending.
     */
    function pendingKeyOf(status) {
      if (status === undefined || status.pendingInteraction === undefined) return undefined
      const interaction = status.pendingInteraction
      // `key` identifies one exact request; `kind` alone repeats across requests.
      return `${String(interaction.kind)}:${String(interaction.key ?? '')}`
    }

    /**
     * Grade one status transition into an alert, or return `undefined` to stay silent.
     * @param previous - status before the change, absent for the first observation.
     * @param next - status after the change.
     * @param runningSince - when the session last started running, in epoch ms, or
     *   undefined when the turn began before this plugin observed it.
     * @param settings - resolved settings for this plugin instance.
     * @returns the alert to raise, if any.
     */
    function grade(previous, next, runningSince, settings) {
      if (next === undefined) return undefined
      const pendingKind = next.pendingInteraction === undefined
        ? undefined
        : String(next.pendingInteraction.kind)
      const previousKind = previous === undefined || previous.pendingInteraction === undefined
        ? undefined
        : String(previous.pendingInteraction.kind)
      if (pendingKind !== undefined) {
        // Only a newly raised request deserves an alert; a replacement request
        // carries a fresh key even when its kind is unchanged.
        if (pendingKeyOf(next) === pendingKeyOf(previous)) return undefined
        return { waiting: true, kind: PENDING_KIND[pendingKind] ?? 'other' }
      }
      if (previousKind !== undefined) return undefined
      if (previous === undefined || previous.running !== true || next.running !== false) return undefined
      if (settings.silentOnFinish) return undefined
      // An unobserved start means the turn predates this page; treat it as long
      // rather than suppressing a long task just because we joined it late.
      if (runningSince !== undefined && Date.now() - runningSince < settings.minSeconds * 1000) return undefined
      return { waiting: false, kind: 'done' }
    }

    /**
     * Ask the window for notification permission once, ignoring repeated prompts.
     */
    function ensurePermission(ctx, text) {
      try {
        if (typeof Notification === 'undefined') return
        if (Notification.permission === 'granted') return
        if (Notification.permission === 'denied') {
          report(ctx, 'desktop notifications are blocked for this app; only the in-app banner can show')
          return
        }
        // 启动时立即请求权限，不要推迟到用户手势之后。
        // `apply` 可能早于页面初始化完成；若一直等不到点击，permission 会停在
        // `default`，而 `default` 下通知无法发出，插件就表现为完全不提醒。
        const ask = () => {
          // A settled promise is the only evidence of what happened: Safari
          // reports 'denied' here and then never prompts again for this origin.
          const settled = Notification.requestPermission()
          if (typeof settled?.then === 'function') {
            void settled.then((result) => {
              if (result !== 'granted') {
                report(ctx, `desktop notification permission settled as "${String(result)}"; `
                  + 'alerts will appear as an in-app banner instead — '
                  + 'allow notifications for this app in the system settings to get desktop toasts')
              }
            }, () => {})
          }
        }
        // 先立即请求一次（v0.1.0 的行为）。若浏览器因为缺少用户手势而
        // 直接返回 default，再挂一次性手势监听补上。
        ask()
        if (Notification.permission === 'default') {
          ctx.effect(() => {
            const events = ['pointerdown', 'keydown']
            for (const name of events) window.addEventListener(name, ask, { once: true, capture: true })
            return () => {
              for (const name of events) window.removeEventListener(name, ask, { capture: true })
            }
          }, 'dsh-task-alerts: permission-gesture')
        }
        report(
          ctx,
          `desktop notification permission is "${String(Notification.permission)}"; `
          + 'it will be requested on your next click (in Safari this may be refused with no prompt, '
          + 'in which case Site Settings must allow notifications for this origin)',
        )
      } catch {
        /* notifications are optional */
      }
    }

    /**
     * Render a duration the way a person reads it.
     * @param ms - elapsed milliseconds.
     * @param text - translator for the unit templates.
     * @returns the localized duration, or '' when there is nothing to show.
     */
    function formatDuration(ms, text) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 1000) return ''
      const total = Math.round(ms / 1000)
      if (total < 60) return text('durationSeconds', { n: String(total) })
      if (total < 3600) {
        return text('durationMinutes', { n: String(Math.floor(total / 60)), s: String(total % 60) })
      }
      return text('durationHours', {
        h: String(Math.floor(total / 3600)),
        m: String(Math.floor((total % 3600) / 60)),
      })
    }

    /**
     * Parse the configured `HH:MM-HH:MM` daily range to minute bounds.
     * @param range - normalized quiet-hours range, or ''.
     * @returns `[from, to)` in minutes, or undefined when disabled.
     */
    function parseQuietHours(range) {
      if (typeof range !== 'string' || range === '') return undefined
      const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/u.exec(range)
      if (match === null) return undefined
      const [, fromHour, fromMinute, toHour, toMinute] = match
      const from = Number(fromHour) * 60 + Number(fromMinute)
      const to = Number(toHour) * 60 + Number(toMinute)
      return from === to ? undefined : [from, to]
    }

    /**
     * Claim this page's single alerting instance.
     *
     * Two mounted copies of the plugin would each subscribe to the same status
     * source and raise every alert twice — identical title, identical body,
     * same second. That is exactly what a duplicated Loader row, an HMR reload
     * that outlives its teardown, or two bundles of this package produce. The
     * claim lives on `window` because the copies are separate closures.
     * @param ctx - Client plugin context.
     * @returns `{ owner, release }`: whether this instance should alert, and a
     *   cleanup that frees the claim when this instance is disposed.
     */
    function claimInstance(ctx) {
      const key = '__dshTaskAlertsOwner__'
      // A unique token distinguishes this instance from a later reload of the
      // same version; releasing only a matching token avoids clobbering a
      // genuinely different live instance.
      const token = `v${VERSION}:${Math.random().toString(36).slice(2)}`
      try {
        const existing = window[key]
        if (existing !== undefined) {
          report(ctx, `another dsh-task-alerts instance (${String(existing)}) already owns alerts on this page; `
            + 'this copy stays idle, which means the plugin is loaded twice')
          return { owner: false, release: () => {} }
        }
        window[key] = token
      } catch {
        // A locked-down window object must not disable the plugin.
      }
      return {
        owner: true,
        release: () => {
          try {
            // Only release our own claim. If someone else took over, leave it.
            if (window[key] === token) delete window[key]
          } catch {
            /* a locked-down window object must not break teardown */
          }
        },
      }
    }

    /**
     * Report a condition instead of failing silently.
     *
     * A notification plugin that dies quietly is indistinguishable from one
     * the user muted, so every failure path here says something.
     * @param ctx - Client plugin context.
     * @param message - what happened.
     * @param detail - optional supporting value.
     */
    function report(ctx, message, detail) {
      const line = `[dsh-task-alerts] ${message}`
      try {
        if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(line, detail ?? '')
      } catch {
        /* a broken logger is not a reason to swallow the message */
      }
      // Also the browser console: the Host log is not what a user can look at
      // when they ask "why did nothing pop up?".
      try {
        console.warn(line, detail ?? '')
      } catch {
        /* logging must never break anything */
      }
    }

    /**
     * Report routine information without screaming "warning" in the console.
     * Normal startup lines are expected; only failure paths need `report`.
     * @param ctx - Client plugin context.
     * @param message - what happened.
     */
    function note(ctx, message) {
      const line = `[dsh-task-alerts] ${message}`
      try { ctx.logger?.info?.(line) } catch { /* logging is optional */ }
      // 用 `log` 而不是 `debug`：浏览器控制台默认隐藏 Verbose 级别，
      // 启动行一旦落在 debug 上就不可见，会让「插件没启动」和
      // 「启动了但没日志」无法区分。
      try { console.log(line) } catch { /* logging is optional */ }
    }

    /**
     * Whether the local clock currently sits inside the quiet range.
     *
     * A range whose end precedes its start wraps past midnight, which is the
     * common "23:00-07:00" case.
     * @param range - normalized quiet-hours range, or ''.
     * @param now - current epoch milliseconds.
     * @returns whether notifications are suppressed.
     */
    function inQuietHours(range, now) {
      const bounds = parseQuietHours(range)
      if (bounds === undefined) return false
      const [from, to] = bounds
      const clock = new Date(now)
      const minute = clock.getHours() * 60 + clock.getMinutes()
      return from < to
        ? minute >= from && minute < to
        : minute >= from || minute < to
    }

    /**
     * Whether one session is muted by configuration.
     *
     * Entries match the full id or any leading prefix, so a short id copied
     * from the UI is enough to silence a session.
     * @param sessionId - session the alert is about.
     * @param muted - configured entries.
     * @returns whether the session never notifies.
     */
    function isMuted(sessionId, muted) {
      if (!Array.isArray(muted) || muted.length === 0) return false
      const id = String(sessionId)
      return muted.some(entry => typeof entry === 'string' && entry !== '' && id.startsWith(entry))
    }

    /**
     * Play a short chime, synthesizing it with Web Audio.
     *
     * No asset ships with the plugin: a two-note figure is generated from an
     * oscillator. That keeps the bundle free of binaries (which also keeps
     * `npm pack` clean) and lets each alert kind choose its own interval.
     *
     * Browsers suspend an AudioContext that was created without user
     * activation, so a failed/resumed-later context is reported once and then
     * left alone; the alert itself is never held up by audio.
     * @param ctx - Client plugin context.
     * @param state - the per-install audio state kept by `install`.
     * @param notes - frequencies in Hz, played in order.
     */
    function chime(ctx, state, notes) {
      try {
        const AudioCtor = globalThis.AudioContext ?? globalThis.webkitAudioContext
        if (typeof AudioCtor !== 'function') {
          report(ctx, 'this Client has no Web Audio, so alerts stay silent')
          return
        }
        if (state.context === undefined) state.context = new AudioCtor()
        const audio = state.context
        // A suspended context is the normal state before the first gesture.
        if (audio.state === 'suspended') void audio.resume().catch(() => {})
        const start = audio.currentTime + 0.01
        notes.forEach((frequency, index) => {
          const at = start + index * 0.16
          const oscillator = audio.createOscillator()
          const gain = audio.createGain()
          oscillator.type = 'sine'
          oscillator.frequency.value = frequency
          // A short attack/decay envelope: a bare square edge on an oscillator
          // clicks audibly, which reads as a bug rather than a chime.
          gain.gain.setValueAtTime(0.0001, at)
          gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.15)
          oscillator.connect(gain)
          gain.connect(audio.destination)
          // Explicitly release the graph nodes when the note finishes, so a
          // long-running page with many alerts does not retain them until GC.
          oscillator.onended = () => {
            try { oscillator.disconnect() } catch { /* already disconnected */ }
            try { gain.disconnect() } catch { /* already disconnected */ }
          }
          oscillator.start(at)
          oscillator.stop(at + 0.16)
        })
      } catch (error) {
        // Audio is the most optional part of all: never let it break an alert.
        if (!state.reported) {
          state.reported = true
          report(ctx, 'could not play the alert sound', error)
        }
      }
    }

    /**
     * Read one optional Client service without requiring it.
     *
     * Declaring a service in `inject` parks the plugin until that service
     * exists — for good, if this shell never provides it. A service that only
     * improves a notification must never be able to silence the plugin
     * entirely, so those are read here instead.
     * @param ctx - Client plugin context.
     * @param name - service key.
     * @returns the service, or undefined when this shell does not provide it.
     */
    function optional(ctx, name) {
      try {
        return ctx.get(name)
      } catch {
        return undefined
      }
    }

    /**
     * Whether this page is hidden, so Chromium may throttle its timers.
     *
     * A hidden page has its sub-minute timers clamped, which turns a short
     * delay into a minute-long one. Code paths that only need a brief
     * synchronous decision must not depend on a timer while this is true.
     * @returns whether the document is hidden.
     */
    function documentHidden() {
      try {
        if (typeof document === 'undefined') return false
        return document.visibilityState === 'hidden' || document.hidden === true
      } catch {
        return false
      }
    }

    /**
     * Whether the DSH window is the application the user is looking at.
     *
     * This matters because macOS does not raise a banner for a notification
     * posted by the frontmost application: it files it silently into
     * Notification Center. A desktop toast is therefore the wrong channel while
     * the user is already in DSH — it is invisible by design — and the in-app
     * banner is the one that actually appears. Away from DSH the toast is
     * exactly right, which is the case this plugin exists for.
     * @returns whether DSH currently owns the foreground.
     */
    function inForeground() {
      try {
        if (typeof document === 'undefined') return false
        return document.visibilityState === 'visible' && document.hasFocus()
      } catch {
        return false
      }
    }

    /**
     * Whether the user is already looking at this session, so a toast would be noise.
     * @param ctx - Client plugin context.
     * @param sessionId - session the alert is about.
     * @returns whether the alert may be suppressed.
     */
    function watching(ctx, sessionId) {
      try {
        if (typeof document === 'undefined') return false
        if (document.visibilityState !== 'visible' || !document.hasFocus()) return false
        const current = ctx.uiSession.adapter.current.getSnapshot()
        return current !== undefined && current.key === sessionId
      } catch {
        return false
      }
    }

    /**
     * Open one session in the main view, if the workspace service allows it.
     * @param ctx - Client plugin context.
     * @param sessionId - session to reveal.
     */
    function openSession(ctx, sessionId) {
      try {
        const workspace = ctx.get('uiWorkspace')
        if (workspace !== undefined && typeof workspace.openSession === 'function') {
          workspace.openSession(sessionId)
        }
      } catch {
        /* the view may be gone, or this Peer may not be allowed to navigate */
      }
      try {
        window.focus()
      } catch {
        /* the window may already be gone */
      }
    }

    /**
     * Raise one desktop notification. Clicking it opens the session.
     * @param ctx - Client plugin context.
     * @param sessionId - session the alert is about.
     * @param heading - short title line.
     * @param body - one-line detail.
     * @param onDropped - called when the platform never showed the toast.
     * @returns the live notification, or undefined when it could not be raised.
     */
    function notify(ctx, sessionId, heading, body, lingerMs) {
      try {
        if (typeof Notification === 'undefined') return undefined
        // Only an explicit refusal stops the attempt. Anything else is tried,
        // because the page-side permission value does not describe whether macOS
        // will actually show the toast.
        if (Notification.permission === 'denied') return undefined
        const note = new Notification(heading, {
          body,
          silent: false,
          // One fixed tag. Windows opens a notification channel per new tag and
          // silently drops toasts once those channels run out, so tagging per
          // session eventually breaks delivery there.
          tag: 'task-alerts',
        })
        note.onclick = () => {
          openSession(ctx, sessionId)
          try { note.close() } catch { /* already closed */ }
        }
        // Retire the toast after the configured linger, as v0.1.0 did.
        //
        // This is deliberately a TIMER, not a close-before-the-next-alert.
        // v0.1.1 removed the timer because a late-firing one could close a
        // newer toast; the fix is to close only the notification this call
        // created (captured here) and to leave a later alert's toast alone.
        //
        // Leaving a toast in Notification Center is what made macOS show this
        // plugin's alerts exactly once: every later alert sharing the tag is a
        // replacement, and a replacement raises no banner.
        const timer = setTimeout(() => {
          deliveryWatches.delete(timer)
          try { note.close() } catch { /* already closed */ }
        }, lingerMs)
        deliveryWatches.add(timer)
        return note
      } catch {
        // 通知是可选通道：构造失败时由调用方回退到应用内横幅。
        return undefined
      }
    }

    /**
     * Raise an in-app banner through `shell.overlay`.
     *
     * This is the fallback for a desktop notification that never made it to
     * the screen — a refused permission, Focus Assist, or a blocked banner —
     * which otherwise disappears without any trace inside DSH.
     * @param ctx - Client plugin context.
     * @param announce - the overlay announcer installed by `apply`.
     * @param sessionId - session the alert is about.
     * @param heading - short title line.
     * @param body - one-line detail.
     */
    function notifyInApp(ctx, announce, sessionId, heading, body, holdMs, kind) {
      if (announce === undefined) return
      try {
        announce({
          heading,
          body,
          holdMs,
          // Carried so the banner can colour itself by alert kind; a completed
          // task and a failure must not look identical.
          kind,
          open: () => { openSession(ctx, sessionId) },
        })
      } catch {
        /* the overlay slot is optional */
      }
    }

    /**
     * Read the resolved settings from the Host endpoint.
     * @param ctx - Client plugin context.
     * @returns the settings, or the fallbacks when the endpoint is unavailable.
     */
    async function readSettings(ctx) {
      try {
        const remote = ctx.get('remote')
        if (remote === undefined || typeof remote.$mount !== 'function') {
          throw new Error('this Client has no Remote service')
        }
        await remote.$mount({
          package: 'dsh-task-alerts',
          descriptors: [{
            id: 'dsh-task-alerts/taskAlerts/read',
            // A Remote descriptor names its Cordis service and its result codec;
            // the Gateway rejects an endpoint missing either one.
            service: 'taskAlerts',
            namespace: 'taskAlerts',
            method: 'read',
            invocation: { kind: 'direct' },
            result: { mode: 'src-json' },
            parameters: [],
          }],
        })
        const service = ctx.get('remote.taskAlerts')
        if (service === undefined) throw new Error('the taskAlerts endpoint did not mount')
        const reply = await service.read()
        if (reply === null || typeof reply !== 'object' || reply.ok !== true) {
          throw new Error('the taskAlerts endpoint refused the read')
        }
        const value = reply.value
        if (value === null || typeof value !== 'object') {
          throw new Error('the taskAlerts endpoint returned no settings')
        }
        return {
          minSeconds: typeof value.minSeconds === 'number' ? value.minSeconds : FALLBACK.minSeconds,
          lingerSeconds: typeof value.lingerSeconds === 'number' ? value.lingerSeconds : FALLBACK.lingerSeconds,
          silentOnFinish: value.silentOnFinish === true,
          silentWhenFocused: value.silentWhenFocused === true,
          // Default to Chinese, matching the Host default: an unexpected or
          // missing value must not silently switch the toast to English.
          language: value.language === 'en' || value.language === 'auto' ? value.language : 'zh',
          remindAfterSeconds: typeof value.remindAfterSeconds === 'number' ? value.remindAfterSeconds : 0,
          quietHours: typeof value.quietHours === 'string' ? value.quietHours : '',
          mutedSessions: Array.isArray(value.mutedSessions) ? value.mutedSessions : [],
          showDuration: value.showDuration !== false,
          inAppFallback: value.inAppFallback !== false,
          sound: value.sound !== false,
        }
      } catch (error) {
        // A missing endpoint must not disable the plugin, but it must not be
        // silent either: a broken settings path otherwise looks like config
        // that simply does nothing.
        try {
          ctx.logger?.warn('dsh-task-alerts: could not read settings from the Host, using defaults', error)
        } catch {
          /* logging is optional */
        }
        return FALLBACK
      }
    }

    /**
     * Pick the copy table for the configured language.
     *
     * A configured `zh`/`en` is used as written, so a toast reads the same on
     * every platform and never changes language behind the user's back when the
     * interface language differs. `auto` follows the DSH UI locale and falls
     * back to the bundle's default (Chinese) for a locale it ships no copy for.
     * @param ctx - Client plugin context.
     * @param configured - resolved `language` setting.
     * @returns the table for that language.
     */
    function tableFor(ctx, configured) {
      if (configured === 'en' || configured === 'zh') return messages[configured]
      try {
        const active = optional(ctx, 'locale')?.getSnapshot().active
        // We ship copy only for zh/en. An `auto` interface in any other locale
        // follows DSH's own fallback convention (English), not the Chinese
        // package default — a French user should not get a Chinese toast.
        return messages[active] ?? messages.en
      } catch {
        return messages.en
      }
    }

    /**
     * Fill `{name}` placeholders in one template.
     * @param template - copy carrying placeholders.
     * @param params - values by placeholder name.
     * @returns the interpolated string.
     */
    function fill(template, params) {
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }

    /**
     * The in-app fallback banner: a small store plus the React view.
     *
     * Kept in the factory closure rather than in a module-level variable so a
     * reload starts from an empty banner and no state outlives its plugin.
     * @returns the announcer the watcher calls and the slot component.
     */
    function createBanner() {
      const React = require('react')
      const h = React.createElement
      let current = null
      const listeners = new Set()

      /**
       * Publish one banner, replacing whatever was on screen.
       * @param notice - the banner content and its click action.
       */
      /** Cancels the pending auto-dismiss of the notice on screen. */
      let dismissTimer

      const announce = (notice) => {
        current = notice
        if (dismissTimer !== undefined) {
          clearTimeout(dismissTimer)
          dismissTimer = undefined
        }
        // A banner that never leaves covers the app for good. It retires after
        // `lingerSeconds`, the only place that setting still applies: desktop
        // notifications are now left to the system to retire.
        if (notice !== null) {
          const hold = notice.holdMs
          dismissTimer = setTimeout(() => {
            dismissTimer = undefined
            announce(null)
          }, hold)
        }
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            /* one broken subscriber must not strand the rest */
          }
        }
      }

      /**
       * Dismiss the banner currently on screen.
       */
      const dismiss = () => { announce(null) }

      /**
       * Read the banner through `useSyncExternalStore`.
       * @returns the notice, or null.
       */
      const useBanner = () => React.useSyncExternalStore(
        (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        () => current,
        () => null,
      )

      /**
       * Accent colour for one alert kind.
       *
       * Every alert used to share the warning colour, so a completed task and a
       * failed one looked identical at a glance. These come from the host theme,
       * so both light and dark themes stay correct without hard-coded values.
       * @param kind - which accent to use.
       * @returns a CSS colour value.
       */
      const accentOf = (kind) => {
        if (kind === 'failed') return 'var(--dsw-alias-state-error-primary)'
        if (kind === 'done') return 'var(--dsw-alias-state-success-primary)'
        return 'var(--dsw-alias-state-warn-primary)'
      }

      /** The overlay entry's component. */
      const Banner = () => {
        const notice = useBanner()
        if (notice === null) return null
        const accent = accentOf(notice.kind)
        const style = {
          position: 'fixed',
          // Upper-middle of the window rather than pinned to the very top: the
          // header area holds the window controls and tab strip, and a card
          // there crowded them. 26vh sits below that chrome while staying in the
          // upper half, which is where the eye lands on arrival.
          top: '26vh',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 1100,
          // A fixed width rather than a `maxWidth`: with only a ceiling the card
          // shrank around short copy, so every alert had a different width and
          // the narrow ones read as cramped. This keeps one shape, and still
          // yields to a small window.
          //
          // 480px is the width a macOS notification banner uses, so the card
          // reads at the size the rest of the system's alerts do.
          width: 'min(420px, calc(100vw - 48px))',
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
          // macOS notification content inset, so the text sits where the user
          // expects it in this size of card.
          padding: '12px 16px',
          // 14px matches the Big Sur+ notification corner radius.
          borderRadius: '14px',
          // `bg-layer-2` is the surface the app's own cards use (white in the
          // light theme, rgb(44,44,46) in the dark one). `bg-overlay` is a
          // dimming scrim, which is why the banner used to read as a grey slab
          // that did not belong to the page.
          background: 'var(--dsw-alias-bg-layer-2)',
          color: 'var(--dsw-alias-label-primary)',
          border: '1px solid var(--dsw-alias-border-l2)',
          // The theme exports no shadow token, so the elevation is composed
          // from the app's own mask colour; a hard-coded rgba would look wrong
          // in the dark theme.
          boxShadow: '0 8px 24px var(--dsw-alias-bg-mask-2), 0 2px 6px var(--dsw-alias-bg-mask-2)',
          fontSize: '14px',
          lineHeight: '20px',
          // The overlay layer is click-through, so this entry opts back in:
          // the banner is the one thing here the user is meant to act on.
          pointerEvents: 'auto',
          cursor: 'pointer',
          // Entrance reads as "something arrived" instead of a hard cut.
          animation: 'dsh-task-alerts-in 160ms ease-out',
        }
        const headingStyle = {
          color: accent,
          fontWeight: '600',
          fontSize: '14px',
          lineHeight: '20px',
        }
        // The body's newlines split "task" from its duration or reason; without
        // `pre-line` the two lines collapse into one run of text.
        const bodyStyle = { whiteSpace: 'pre-line', lineHeight: '21px' }
        return h('div', {
          role: 'alert',
          style,
          onClick: () => {
            try {
              notice.open()
            } finally {
              dismiss()
            }
          },
        },
        // The keyframes are emitted as a sibling style element so unmounting the
        // banner removes them with it; a stylesheet side effect would outlive it.
        h('style', null, '@keyframes dsh-task-alerts-in{from{opacity:0;transform:translateX(-50%) translateY(-6px)}to{opacity:1;transform:translateX(-50%) translateY(0)}}'),
        h('div', { style: headingStyle }, notice.heading),
        h('div', { style: bodyStyle }, notice.body),
        )
      }

      return {
        announce,
        /** @returns the overlay component. */
        render: () => Banner,
      }
    }

    /**
     * Resolve a translator for the configured language.
     *
     * The configured language is read on every call so a late-arriving Host
     * value applies to the next toast without rebuilding the watcher.
     * @param ctx - Client plugin context.
     * @param languageOf - current `language` setting.
     * @returns a `(key, params?) => string` reader.
     */
    function translator(ctx, languageOf) {
      let bound
      try {
        bound = optional(ctx, 'locale')?.bind(NS)
      } catch {
        bound = undefined
      }
      return (key, params) => {
        const configured = languageOf()
        const bundled = tableFor(ctx, configured)
        // `auto` alone delegates to the shared dictionaries; a fixed language
        // must not be overridden by the interface locale.
        if (configured === 'auto' && bound !== undefined) {
          try {
            const resolved = bound(key, params)
            // The service answers with the key itself when the namespace has no
            // entry yet, so a bare key means "not translated" — never show it.
            if (resolved !== key) return resolved
          } catch {
            /* fall through to the bundled table */
          }
        }
        return fill(bundled[key] ?? key, params)
      }
    }

    /**
     * Install the status watcher on a Client context.
     * @param ctx - Client plugin context.
     * @param announce - in-app banner publisher owned by `apply`.
     * @returns a disposer removing the watcher and every timer it started.
     */
    async function install(ctx, announce) {
      // `inject: []` means `apply` may run before `uiSession` exists. Waiting
      // reactively keeps the plugin installable instead of idle forever, and
      // reports the wait rather than leaving it invisible.

      try {
        const locale = optional(ctx, 'locale')
        if (locale !== undefined) {
          ctx.effect(() => locale.register(NS, messages), 'dsh-task-alerts: dictionaries')
        }
      } catch {
        /* the shared locale service is always present in the Web shell */
      }
      const text = translator(ctx, () => settings.language)

      // The watcher subscribes before the Host settings arrive, so `settings`
      // starts at the fallbacks and is replaced once the read settles.
      let settings = FALLBACK
      const timers = new Set()
      const runningSince = new Map()
      const previous = new Map()
      /** When each session's current wait started, keyed by interaction identity. */
      const waitingSince = new Map()
      /** Sessions whose escalation reminder already fired for the current wait. */
      const reminded = new Set()
      /** Pending-interaction identity last seen per session, to detect a new request. */
      const pendingOf = new Map()
      /**
       * Authoritative turn state per session.
       *
       * The status event stream reports each transition once, but the merged
       * snapshot also folds in a list reconcile that can replay a stale
       * `running: true`. Counting turns here means a replayed transition has no
       * new identity and therefore cannot announce the same turn twice.
       */
      const turns = new Map()
      /** Turn identity already reported as failed, so it cannot also read as done. */
      const failedFor = new Map()
      /**
       * Turns whose failure toast has already been raised. Multiple error
       * events in one turn are common (provider retries); only the first is
       * worth announcing.
       */
      const failedAnnounced = new Set()
      /**
       * Completions awaiting the hand-off grace window, keyed by session and
       * then by turn. One slot per turn means a new turn starting in the grace
       * window can no longer overwrite a completion that has not fired yet.
       */
      const pendingClaims = new Map()
      /**
       * When a turn was just reported as completed, a pending interaction that
       * arrives a beat later is the same hand-off, not a new event. Suppress a
       * waiting alert that follows a completion too closely.
       */
      const recentDone = new Map()
      /** Whether the authoritative running events are available. */
      let liveStatus = false
      let primed = false

      /**
       * Session title with the id as the last resort.
       * @param sessionId - session the alert is about.
       * @returns display text.
       */
      const readTitle = (sessionId) => {
        try {
          const sessions = optional(ctx, 'sessions')
          const row = sessions?.list.getSnapshot().byId[sessionId]
          if (row !== undefined) {
            const title = row.title || row.displayTitle
            if (typeof title === 'string' && title.trim() !== '') return clip(title, TITLE_LIMIT)
          }
        } catch {
          /* fall through to the short id */
        }
        return text('unknownTitle', { id: String(sessionId).slice(0, 8) })
      }

      /**
       * Whether a row is a subagent transcript, whose turns the user never waits on.
       * @param sessionId - session the alert is about.
       * @returns whether alerts for it are suppressed.
       */
      const isSubagent = (sessionId) => {
        try {
          const sessions = optional(ctx, 'sessions')
          const row = sessions?.list.getSnapshot().byId[sessionId]
          if (row !== undefined && (row.origin === 'subagent' || row.parentId !== undefined)) return true
          // A child that was never opened has no list row at all; the sessions
          // service still resolves its address, and its turn is not the one the
          // user is waiting on.
          return typeof sessions?.subagentAddress === 'function'
            && sessions.subagentAddress(sessionId) !== undefined
        } catch {
          return false
        }
      }

      /**
       * Whether this alert must not be raised at all.
       *
       * Subagent transcripts and muted sessions are skipped silently; quiet
       * hours suppress the desktop banner but keep the in-app one, so an
       * overnight task still leaves a trace inside DSH.
       * @param sessionId - session the alert is about.
       * @returns whether to stay silent.
       */
      const skip = (sessionId) => isSubagent(sessionId)
        || isMuted(sessionId, settings.mutedSessions)
        || (settings.silentWhenFocused && watching(ctx, sessionId))

      /** Filter/audio state owned by this install. */
      const audio = { context: undefined, reported: false }

      /**
       * Raise one alert for a session.
       * @param sessionId - session the alert is about.
       * @param heading - localized heading.
       * @param body - localized body.
       * @param kind - which chime to play.
       */
      const raise = (sessionId, heading, body, kind) => {
        if (skip(sessionId)) return
        const now = Date.now()
        const doneAt = recentDone.get(sessionId)
        if (kind === 'waiting' && doneAt !== undefined) {
          recentDone.delete(sessionId)
          // A hand-off that surfaces just after the completion was announced
          // describes the same event; a second toast would be noise.
          if (now - doneAt <= HANDOFF_GRACE_MS * 2) return
        }
        if (kind === 'done') recentDone.set(sessionId, now)
        const quiet = inQuietHours(settings.quietHours, Date.now())
        // 直接发送，不要排队等待权限就绪。
        // 排队方案需要有人触发重放才能发出，而权限可能永远停在 `default`，
        // 排队的通知就成了永远不会兑现的负载。
        //
        // Which channel to use depends on where the user is looking, because the
        // two platforms disagree about foreground notifications:
        //
        // - macOS never raises a banner for a notification posted by the
        //   frontmost application; it files it silently into Notification
        //   Center. While the user is in DSH the toast is invisible BY DESIGN,
        //   so the in-app banner is the only channel that can be seen.
        // - Away from DSH the toast is exactly right, and the banner could not
        //   be seen anyway.
        //
        // Neither the `show` event nor the permission value can tell these
        // apart: Electron reports `show` as soon as the toast is handed over,
        // and DSH answers every permission check with `true`. Foreground state
        // is the honest signal, so it picks the channel.
        // One rule for every platform, so the feature behaves the same wherever
        // DSH runs:
        //
        //   user looking at DSH  -> in-app banner
        //   DSH in the background -> desktop notification
        //   quiet hours           -> banner only
        //
        // The foreground split is not a preference. macOS will not raise a
        // banner for a notification posted by the frontmost application; it
        // files it into Notification Center where the user never sees it. The
        // banner is the only channel that can be seen at that moment. In the
        // background the banner cannot be seen, so the toast takes over.
        //
        // Windows tolerates a foreground toast, but the platforms are kept
        // identical on purpose: one behaviour to reason about, one behaviour to
        // test, and no surprise when the same plugin runs on the other platform.
        const wantsBannerOnly = quiet || inForeground()
        const note = wantsBannerOnly
          ? undefined
          : notify(ctx, sessionId, heading, body, settings.lingerSeconds * 1000)
        // No toast is on screen, so the banner is the only channel left. It is
        // raised when the foreground/quiet rule skipped the toast by design —
        // otherwise `inAppFallback: false` would leave such an alert with nothing
        // but the chime. When the toast was actually attempted and failed,
        // `inAppFallback` still decides, so a user who turned the banner off
        // keeps it off.
        if (note === undefined && (wantsBannerOnly || settings.inAppFallback)) {
          notifyInApp(
            ctx, announce, sessionId, heading, body, settings.lingerSeconds * 1000, kind,
          )
        }
        // The sound carries the information when neither visual channel is
        // being looked at — which is exactly the long-task case this plugin
        // exists for. Quiet hours keep it off with everything else.
        if (settings.sound && !quiet) chime(ctx, audio, CHIME[kind] ?? CHIME.waiting)
      }

      /**
       * Announce one finished turn, unless it was already announced or failed.
       *
       * `turn` identifies the run: a turn reported twice — by the status event
       * and by a lagging list row — must produce exactly one notification.
       * @param sessionId - session the alert is about.
       * @param turn - identity of the turn that ended.
       * @param started - when that turn started, or undefined when unobserved.
       */
      const announceDone = (sessionId, turn, started) => {
        // `onRunning` only ever announces the falling edge of one turn once, so
        // this is the sole place a completion can be raised for that turn.
        // A turn whose failure was already reported must not also read as a
        // completion; the user would see two toasts for one task.
        if (failedFor.get(sessionId) === turn) return
        if (settings.silentOnFinish) return
        // A turn that stops to ask the user something is a HAND-OFF, not a
        // completion: the agent goes idle while the request is pending.
        //
        // Check the live snapshot here, not only `pendingOf`: the pending
        // interaction can arrive after the grace timer fires, and a stale
        // `pendingOf` alone would then let a "finished" toast slip out first.
        try {
          const status = ctx.uiSession.sessionStatus.getSnapshot().get(sessionId)
          if (status !== undefined && pendingKeyOf(status) !== undefined) return
        } catch {
          /* snapshot unavailable; fall back to the last observed value below */
        }
        // A turn that stops to ask the user something is a HAND-OFF, not a
        // completion: the waiting alert already covers it.
        if (pendingOf.get(sessionId) !== undefined) return
        // An unobserved start means the turn predates this page; treat it as
        // long rather than suppressing a task merely because we joined late.
        if (started !== undefined && Date.now() - started < settings.minSeconds * 1000) return
        const title = readTitle(sessionId)
        const took = started === undefined ? '' : formatDuration(Date.now() - started, text)
        const body = settings.showDuration && took !== ''
          ? text('bodyDone', { title, duration: took })
          : text('bodyDoneNoTime', { title })
        raise(sessionId, text('done'), body, 'done')
      }

      /**
       * Record one authoritative running-state change and announce its end.
       * @param sessionId - session the alert is about.
       * @param running - whether the agent is now running.
       */
      const onRunning = (sessionId, running) => {
        if (sessionId === undefined) return
        const state = turns.get(sessionId) ?? { turn: 0, running: false }
        if (running === state.running) return
        if (running) {
          // A new turn starting is proof that the previous one really ended:
          // there is no hand-off to wait for. Settle any completion still in
          // its grace window now, rather than letting this turn overwrite it
          // and lose the earlier notification.
          const claims = pendingClaims.get(sessionId)
          if (claims !== undefined) {
            pendingClaims.delete(sessionId)
            for (const claim of claims.values()) {
              clearTimeout(claim.timer)
              timers.delete(claim.timer)
              if (!claim.cancelled) announceDone(sessionId, claim.turn, claim.started)
            }
          }
          // A new turn: it owns a fresh identity, so a later end alerts again.
          // The opening baseline is tracked too, but its start stays unknown so
          // a turn already in flight is never mistaken for a short one.
          state.turn += 1
          state.running = true
          turns.set(sessionId, state)
          if (primed) runningSince.set(sessionId, Date.now())
          failedFor.delete(sessionId)
          failedAnnounced.clear()
          // A genuinely new turn may ask the user something right away; that
          // wait is not the tail of the previous completion, so stop treating
          // a following waiting alert as a duplicate.
          recentDone.delete(sessionId)
          return
        }
        state.running = false
        const ended = state.turn
        turns.set(sessionId, state)
        // Read the start before clearing it: the caller below needs it for both
        // the threshold and the reported duration.
        const started = runningSince.get(sessionId)
        runningSince.delete(sessionId)
        if (!primed) return
        // The falling edge and the pending interaction that caused it travel on
        // different paths and may arrive in either order. Waiting one macrotask
        // lets a hand-off in the same beat claim the turn first, so a turn that
        // stopped to ask a question is never also reported as finished.
        const claim = { turn: ended, started, cancelled: false }
        const claims = pendingClaims.get(sessionId) ?? new Map()
        claims.set(ended, claim)
        pendingClaims.set(sessionId, claims)
        // The grace window exists only to let a hand-off in the SAME beat claim
        // the turn before it is reported as finished. It is a timing nicety, not
        // a correctness requirement — `announceDone` re-checks the live snapshot
        // itself before alerting.
        //
        // It must not be a plain timer on a hidden page. Chromium clamps timers
        // on hidden pages, so a 400ms delay can fire up to a minute late or be
        // dropped outright when the session state changes underneath it. That
        // made every alert vanish exactly when the user had switched away — the
        // one case this plugin exists for.
        //
        // So a hidden page decides immediately; only a visible page (where
        // timers are not throttled) waits out the grace window.
        const settle = () => {
          const live = pendingClaims.get(sessionId)
          if (live === undefined || live.get(ended) !== claim) return
          live.delete(ended)
          if (live.size === 0) pendingClaims.delete(sessionId)
          // A pending interaction may have arrived after the grace window
          // began; the snapshot check in announceDone is the final arbiter.
          if (!claim.cancelled) announceDone(sessionId, claim.turn, claim.started)
        }
        if (documentHidden()) {
          settle()
        } else {
          claim.timer = setTimeout(settle, HANDOFF_GRACE_MS)
          timers.add(claim.timer)
        }
      }

      const stop = ctx.uiSession.sessionStatus.subscribe(() => {
        let statuses
        try {
          statuses = ctx.uiSession.sessionStatus.getSnapshot()
        } catch {
          return
        }
        for (const [sessionId, status] of statuses) {
          const before = previous.get(sessionId)
          const waitKey = pendingKeyOf(status)
          if (primed && waitKey !== pendingOf.get(sessionId) && waitKey !== undefined) {
            // A pending request IS why the turn stopped: cancel every completion
            // still queued for that session rather than reporting both.
            const claims = pendingClaims.get(sessionId)
            if (claims !== undefined) {
              for (const claim of claims.values()) claim.cancelled = true
              pendingClaims.delete(sessionId)
            }
            // Date this wait so the escalation reminder can measure it.
            waitingSince.set(sessionId, { key: waitKey, at: Date.now() })
            reminded.delete(sessionId)
            raise(
              sessionId,
              text(PENDING_KIND[String(status.pendingInteraction?.kind)] ?? 'other'),
              text('bodyWaiting', { title: readTitle(sessionId) }),
              'waiting',
            )
          }
          if (waitKey === undefined) {
            waitingSince.delete(sessionId)
            reminded.delete(sessionId)
          }
          pendingOf.set(sessionId, waitKey)
          if (liveStatus) {
            // A session first seen here has no turn state yet. Seeding it from
            // the snapshot lets a turn already in flight still end once; its
            // start stays unknown, which is what makes it count as long.
            if (!turns.has(sessionId)) {
              turns.set(sessionId, { turn: 0, running: status.running === true })
            }
            // A session first seen here as running is a fresh turn: any failure
            // recorded for a previous turn must not suppress its completion.
            if (status.running === true) {
              failedFor.delete(sessionId)
              failedAnnounced.clear()
            }
          } else {
            // Without the event stream this snapshot is the only transition
            // source. Seed the first observation from the previous snapshot so
            // the opening baseline does not itself look like a change.
            if (!turns.has(sessionId)) {
              turns.set(sessionId, { turn: 0, running: before?.running === true })
            }
            onRunning(sessionId, status.running === true)
          }
        }
        for (const sessionId of [...previous.keys()]) {
          if (statuses.has(sessionId)) continue
          runningSince.delete(sessionId)
          waitingSince.delete(sessionId)
          reminded.delete(sessionId)
          pendingOf.delete(sessionId)
          turns.delete(sessionId)
          failedFor.delete(sessionId)
          failedAnnounced.clear()
          recentDone.delete(sessionId)
        }
        previous.clear()
        for (const [sessionId, status] of statuses) previous.set(sessionId, status)
        // The opening snapshot is a baseline, never a burst of alerts.
        primed = true
      })

      /**
       * Subscribe to the Host events that report each transition exactly once.
       *
       * The merged status snapshot answers "what is true now", which a list
       * reconcile may briefly get wrong; `api-session/status` answers "what just
       * happened". Notifications follow the latter whenever it is available.
       */
      let stopEvents
      try {
        const remote = ctx.get('remote')
        if (remote !== undefined && typeof remote.$on === 'function') {
          const offRunning = remote.$on('api-session/status', (sessionId, running) => {
            // Evidence, not intent: a delivered event is the only proof that
            // the stream works. Until one arrives the snapshot stays
            // authoritative, because `$on` succeeding proves nothing.
            liveStatus = true
            onRunning(sessionId, running === true)
          })
          const offError = remote.$on('api-session/error', (sessionId, message) => {
            if (!primed || sessionId === undefined) return
            const state = turns.get(sessionId)
            const turn = state === undefined ? 0 : state.turn
            // Record which turn failed so its end is not announced as a success.
            failedFor.set(sessionId, turn)
            // One failure toast per turn: retries and repeated error events are
            // noise, not new information for the user.
            if (failedAnnounced.has(`${sessionId}:${turn}`)) return
            failedAnnounced.add(`${sessionId}:${turn}`)
            const reason = clip(message, REASON_LIMIT) || 'error'
            raise(sessionId, text('failed'), text('bodyFailed', { title: readTitle(sessionId), reason }), 'failed')
          })
          stopEvents = () => {
            try { offRunning() } catch { /* already disposed */ }
            try { offError() } catch { /* already disposed */ }
          }
          // Do NOT mark the stream live merely because `$on` returned a
          // disposer. A subscription can succeed while the Gateway denies the
          // event's resource, or forwards nothing at all — in which case
          // treating it as authoritative disables the snapshot fallback and the
          // plugin goes silent forever. `onRunning` flips this on the first
          // event that actually arrives.
        }
      } catch {
        /* the status snapshot remains the only source without event forwarding */
      }

      /**
       * Re-alert once for a wait that has gone unanswered, so a missed first
       * banner is not the last chance to notice the task.
       *
       * Runs on a coarse tick rather than one timer per wait: waits start and
       * end in bursts, and a single sweep cannot leak a timer per session.
       */
      const escalate = () => {
        try {
          if (settings.remindAfterSeconds <= 0) return
          const statuses = ctx.uiSession.sessionStatus.getSnapshot()
          for (const [sessionId, waited] of waitingSince) {
            const status = statuses.get(sessionId)
            if (status === undefined || pendingKeyOf(status) !== waited.key) {
              waitingSince.delete(sessionId)
              reminded.delete(sessionId)
              continue
            }
            if (reminded.has(sessionId)) continue
            if (Date.now() - waited.at < settings.remindAfterSeconds * 1000) continue
            // Marked before raising so a throwing notification cannot loop.
            reminded.add(sessionId)
            const took = formatDuration(Date.now() - waited.at, text)
            const title = readTitle(sessionId)
            const body = took === ''
              ? text('bodyWaiting', { title })
              : text('bodyWaitingSince', { title, duration: took })
            raise(sessionId, text('stillWaiting'), body, 'waiting')
          }
        } catch {
          /* the status source may be gone during teardown */
        }
      }
      const tick = setInterval(escalate, ESCALATE_TICK_MS)

      settings = await readSettings(ctx)
      ensurePermission(ctx, text)

      return () => {
        try { stop() } catch { /* already disposed */ }
        try { stopEvents?.() } catch { /* already disposed */ }
        clearInterval(tick)
        for (const timer of timers) clearTimeout(timer)
        timers.clear()
        // A pending delivery watch would otherwise outlive the plugin and raise
        // a banner for a session this instance no longer knows about.
        for (const timer of deliveryWatches) clearTimeout(timer)
        deliveryWatches.clear()
        pendingClaims.clear()
        waitingSince.clear()
        reminded.clear()
        failedAnnounced.clear()
        recentDone.clear()
      }
    }

    return {
      // Declaring ANY service here parks the whole plugin until that service
      // exists — silently, and for good, if this shell never provides it. A
      // notification plugin that quietly never installs is indistinguishable
      // from one the user muted, so nothing is declared and every service is
      // read on demand below, where a miss can be reported.
      inject: ['uiSession', 'sessions'],
      apply(ctx) {
        const { owner, release } = claimInstance(ctx)
        // HMR reloads re-run this factory on the same window without a full
        // refresh. Releasing the claim on teardown is what lets the new copy
        // take over instead of staying idle forever.
        ctx.effect(() => release, 'dsh-task-alerts: single-instance')
        // One line naming what this shell actually provides. Without it a
        // missing notification cannot be told apart from a plugin that is not
        // running, which is what made this plugin undiagnosable at a distance.
        try {
          const present = ['uiSession', 'sessions', 'locale', 'slots', 'remote']
            .filter(n => optional(ctx, n) !== undefined)
          const line = `v${VERSION} started; available services: ${present.join(', ') || 'none'}`
            + (owner ? '' : ' — INACTIVE (duplicate instance)')
          if (owner) note(ctx, line)
          else report(ctx, line)
        } catch {
          /* diagnostics must never block startup */
        }
        // The banner is an optional extra. Anything it needs — React, the
        // overlay slot — must never be able to stop the notification watcher
        // from installing, so every part of it is guarded and `announce` stays
        // absent when it cannot be built.
        let announce
        try {
          const banner = createBanner()
          announce = banner.announce
          // `inject: []` means `apply` runs before `slots` exists, so a one-shot
          // `ctx.slots...` would throw, be caught, and leave no overlay entry at
          // all — with nothing on screen to show for it. Wait for the service.
          const mountBanner = ctx.inject(['slots'], (slotScope) => {
            slotScope.effect(() => slotScope.slots.inject('shell.overlay', () => slotScope.slots.register(
              { name: 'shell.overlay', id: 'task-alerts.banner', order: 20 },
              // `register` takes the component itself. Passing a wrapper that
              // RETURNS a component makes React treat the wrapper as the
              // component, and rendering a function as a child throws.
              banner.render(),
            )), 'dsh-task-alerts: banner')
          })
          ctx.effect(() => mountBanner, 'dsh-task-alerts: banner-gate')
        } catch (error) {
          report(ctx, 'in-app fallback unavailable, desktop notifications still work', error)
        }
        // Install behind the status source rather than at apply time: with no
        // declared inject, the plugin can run before `uiSession` exists, and a
        // one-shot check would then leave it idle forever. This callback runs
        // when the service arrives and again if it is replaced.
        if (optional(ctx, 'uiSession') === undefined) {
          // Normal during boot, but never silent: this is the state in which
          // the plugin does nothing at all.
          report(ctx, 'waiting for uiSession.sessionStatus before task alerts can observe turns')
        }
        if (!owner) return
        const waitForStatus = ctx.inject(['uiSession'], (scope) => {
          scope.effect(async () => {
            try {
              return await install(scope, announce)
            } catch (error) {
              // A failed install must be visible; an empty handler hides every
              // configuration problem behind "the plugin does nothing".
              scope.logger?.error?.('dsh-task-alerts: failed to install', error)
              return () => {}
            }
          }, 'dsh-task-alerts: watcher')
        })
        ctx.effect(() => waitForStatus, 'dsh-task-alerts: watcher-gate')
      },
    }
  },
})
