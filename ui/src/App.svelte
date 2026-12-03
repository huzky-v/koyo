<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { api, ApiError, type Inbox, type MailMeta, type PublicConfig } from "./api";
  import Setup from "./Setup.svelte";
  import { parseMail, type ParsedMail } from "./mail";
  import bannerDark from "../koyo-banner-dark.svg";
  import bannerLight from "../koyo-banner-light.svg";

  const STORE = "koyo.inbox";
  const READ_STORE = "koyo.read";

  let cfg = $state<PublicConfig | null>(null);
  let error = $state("");
  let busy = $state(false);
  let needLogin = $state(false);
  let passcode = $state("");

  let inbox = $state<Inbox | null>(null);
  let messages = $state<MailMeta[]>([]);
  let readIds = $state<Set<string>>(new Set());
  let remaining = $state(0);
  let ttlWindow = $state(600);
  let wsOpen = $state(false);
  let selected = $state<string | null>(null);
  let mail = $state<ParsedMail | null>(null);
  let copied = $state(false);
  let ttl = $state(10);
  let shellEl = $state<HTMLElement>();
  let topbarEl = $state<HTMLElement>();
  let stageEl = $state<HTMLElement>();
  let logoReady = $state(false);
  let resizeObserver: ResizeObserver | undefined;
  let logoFrame = 0;
  let theme = $state<"light" | "dark">(document.documentElement.dataset.theme === "dark" ? "dark" : "light");

  function toggleTheme() {
    theme = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#0d1117" : "#f8f7f4");
    try {
      localStorage.setItem("koyo.theme", theme);
    } catch {}
  }

  let ws: WebSocket | null = null;
  let retry = 0;
  let timers: number[] = [];

  const expired = $derived(inbox !== null && remaining <= 0);
  const clock = $derived(
    `${String(Math.floor(Math.max(remaining, 0) / 60)).padStart(2, "0")}:${String(Math.max(remaining, 0) % 60).padStart(2, "0")}`,
  );
  const ttlProgress = $derived(
    inbox && !expired ? Math.max(2, Math.min(100, Math.round((remaining / Math.max(ttlWindow, 1)) * 100))) : 0,
  );
  const ttlOptions = $derived(cfg ? [5, 10, 30, 60].filter((m) => m <= cfg!.maxTtlMinutes) : [5, 10, 30, 60]);

  const hasUnread = $derived(!!inbox && messages.some((m) => !readIds.has(m.id)));

  let baseFavicon: string | null = null;
  $effect(() => {
    const unread = hasUnread;
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
    if (!link) return;
    (async () => {
      try {
        baseFavicon ??= await (await fetch(link.getAttribute("href") ?? "/favicon.svg")).text();
        if (!unread) {
          link.href = "/favicon.svg";
          return;
        }
        const svg = baseFavicon.replace(
          /<\/svg>\s*$/,
          '<circle cx="232" cy="-8" r="36" fill="#facc15"/></svg>',
        );
        link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
      } catch {}
    })();
  });

  function syncRemaining() {
    if (!inbox) {
      remaining = 0;
      return;
    }
    remaining = Math.floor((inbox.expiresAt - Date.now()) / 1000);
    if (remaining > ttlWindow) ttlWindow = remaining;
  }

  function fail(e: unknown) {
    if (e instanceof ApiError && e.status === 401) {
      needLogin = true;
      resetSession();
      return;
    }
    error = e instanceof ApiError ? e.message : "Something went wrong";
  }

  function save() {
    if (inbox) localStorage.setItem(STORE, JSON.stringify(inbox));
    else localStorage.removeItem(STORE);
  }

  function saveRead() {
    if (!inbox) {
      localStorage.removeItem(READ_STORE);
      return;
    }
    try {
      localStorage.setItem(READ_STORE, JSON.stringify({ address: inbox.address, ids: [...readIds] }));
    } catch {}
  }

  function loadRead(address: string) {
    try {
      const raw = localStorage.getItem(READ_STORE);
      if (!raw) return new Set<string>();
      const parsed = JSON.parse(raw) as { address?: string; ids?: string[] };
      return parsed.address === address && Array.isArray(parsed.ids) ? new Set(parsed.ids) : new Set<string>();
    } catch {
      return new Set<string>();
    }
  }

  async function refresh() {
    if (!inbox) return;
    try {
      const r = await api.inbox(inbox);
      messages = r.messages;
      inbox.expiresAt = r.expiresAt ?? inbox.expiresAt;
      syncRemaining();
    } catch (e) {
      if (e instanceof ApiError && (e.status === 410 || e.status === 403)) {
        drop();
      } else fail(e);
    }
  }

  function connect() {
    if (!inbox || expired) return;
    ws?.close();
    const sock = new WebSocket(api.wsUrl(inbox));
    ws = sock;
    sock.onopen = () => {
      wsOpen = true;
      retry = 0;
      refresh();
    };
    sock.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "mail" && !messages.some((m) => m.id === msg.message.id)) messages = [msg.message, ...messages];
      } catch {}
    };
    sock.onclose = () => {
      wsOpen = false;
      if (ws === sock && inbox && !expired) timers.push(window.setTimeout(connect, Math.min(1000 * 2 ** retry++, 30000)));
    };
  }

  async function generate() {
    error = "";
    busy = true;
    try {
      inbox = await api.generate(ttl);
      ttlWindow = ttl * 60;
      syncRemaining();
      readIds = new Set();
      save();
      saveRead();
      messages = [];
      selected = null;
      mail = null;
      connect();
    } catch (e) {
      fail(e);
    } finally {
      busy = false;
    }
  }

  async function extend() {
    if (!inbox) return;
    try {
      const r = await api.extend(inbox, cfg?.defaultTtlMinutes ?? 10);
      inbox.expiresAt = r.expiresAt;
      syncRemaining();
      ttlWindow = Math.max(ttlWindow, remaining);
      save();
    } catch (e) {
      fail(e);
    }
  }

  async function discard() {
    if (inbox) await api.remove(inbox).catch(() => {});
    drop();
  }

  function drop() {
    ws?.close();
    ws = null;
    wsOpen = false;
    inbox = null;
    messages = [];
    readIds = new Set();
    selected = null;
    mail = null;
    remaining = 0;
    save();
    saveRead();
  }

  async function open(id: string) {
    if (!inbox) return;
    selected = id;
    if (!readIds.has(id)) {
      readIds = new Set(readIds).add(id);
      saveRead();
    }
    mail = null;
    try {
      mail = await parseMail(await api.raw(inbox, id));
    } catch (e) {
      fail(e);
    }
  }

  function backToList() {
    selected = null;
    mail = null;
  }

  function resetSession() {
    ws?.close();
    ws = null;
    wsOpen = false;
    cfg = null;
  }

  async function login(e: SubmitEvent) {
    e.preventDefault();
    if (busy || !passcode) return;
    busy = true;
    error = "";
    try {
      await api.login(passcode);
      passcode = "";
      needLogin = false;
      await boot();
    } catch (err) {
      error = err instanceof ApiError ? err.message : "Something went wrong";
    } finally {
      busy = false;
    }
  }

  async function logout() {
    await api.logout().catch(() => {});
    inbox = null;
    messages = [];
    selected = null;
    mail = null;
    save();
    resetSession();
    needLogin = true;
  }

  async function copy() {
    if (!inbox) return;
    await navigator.clipboard.writeText(inbox.address);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  async function boot() {
    try {
      cfg ??= await api.config();
      ttl = cfg.defaultTtlMinutes;
      ttlWindow = ttl * 60;
      const stored = localStorage.getItem(STORE);
      if (stored && !inbox) {
        inbox = JSON.parse(stored);
        if (inbox) readIds = loadRead(inbox.address);
        syncRemaining();
        await refresh();
        if (inbox) {
          syncRemaining();
          connect();
        }
      }
    } catch (e) {
      fail(e);
    }
  }

  function placeLogo() {
    if (!shellEl || !topbarEl || !stageEl) return;
    shellEl.style.setProperty("--stage-top", `${stageEl.offsetTop}px`);
    shellEl.style.setProperty("--topbar-mid", `${topbarEl.offsetTop + topbarEl.offsetHeight / 2}px`);
  }

  onMount(() => {
    placeLogo();
    resizeObserver = new ResizeObserver(placeLogo);
    if (shellEl) resizeObserver.observe(shellEl);
    logoFrame = requestAnimationFrame(() => (logoReady = true));
    boot();
    timers.push(
      window.setInterval(() => {
        if (inbox) remaining = Math.floor((inbox.expiresAt - Date.now()) / 1000);
      }, 1000),
      window.setInterval(() => {
        if (inbox && !wsOpen && !expired) refresh();
      }, 8000),
    );
  });
  onDestroy(() => {
    timers.forEach(clearInterval);
    resizeObserver?.disconnect();
    cancelAnimationFrame(logoFrame);
    ws?.close();
  });

  const fmtTime = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const fmtSize = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${Math.ceil(bytes / 1024)} KB`);

  function senderName(from: string) {
    const clean = from.replace(/<[^>]+>/g, "").replace(/"/g, "").trim();
    return clean || from || "Unknown";
  }

  function senderInitial(from: string) {
    const name = senderName(from);
    const ch = name.match(/[A-Za-z0-9]/)?.[0] ?? "?";
    return ch.toUpperCase();
  }

  function senderTone(from: string) {
    let hash = 0;
    for (let i = 0; i < from.length; i++) hash = (hash * 31 + from.charCodeAt(i)) | 0;
    return Math.abs(hash) % 5;
  }
</script>

<div class="shell" bind:this={shellEl}>
  <div class="logo" class:mini={Boolean(inbox)} class:ready={logoReady}>
    <img class="banner-light" src={bannerLight} alt="Koyo" />
    <img class="banner-dark" src={bannerDark} alt="Koyo" />
  </div>

  <header class="topbar" bind:this={topbarEl}>

    <nav class="top-actions" aria-label="Application actions">
      {#if cfg?.passcode}
        <button type="button" class="nav-pill" onclick={logout}>Sign out</button>
      {/if}
      <button
        type="button"
        class="nav-pill icon-only"
        aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
        title={theme === "dark" ? "Light mode" : "Dark mode"}
        onclick={toggleTheme}
      >
        {#if theme === "dark"}
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
          </svg>
        {:else}
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
          </svg>
        {/if}
      </button>
    </nav>
  </header>

  <main class="stage" class:active={Boolean(inbox)} bind:this={stageEl}>
  <div class="banner" class:hidden={Boolean(inbox)} aria-hidden="true"></div>

  {#if error}
    <div class="alert" role="alert">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      <span>{error}</span>
      <button type="button" class="alert-close" aria-label="Dismiss error" onclick={() => (error = "")}>×</button>
    </div>
  {/if}

  {#if needLogin}
    <form class="auth-flow" onsubmit={login}>
      <div class="auth-header">
        <div class="auth-badge" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2.5" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </div>
        <div class="auth-copy">
          <h2>Enter the passcode</h2>
          <p>This Koyo instance is private.</p>
        </div>
      </div>

      <div class="auth-field">
        <label class="auth-label" for="passcode-input">Passcode</label>
        <input
          id="passcode-input"
          class="auth-input"
          type="password"
          bind:value={passcode}
          autocomplete="current-password"
          placeholder="Your passcode"
          required
        />
      </div>

      <button type="submit" class="btn-primary full" disabled={busy || !passcode}>
        {#if busy}
          <span class="spinner" aria-hidden="true"></span>
        {/if}
        Unlock
      </button>
    </form>
  {:else if cfg?.setup}
    <Setup
      onfinished={async () => {
        cfg = null;
        await boot();
      }}
    />
  {:else if cfg && !cfg.configured}
    <section class="auth-flow" role="status">
      <h2>Not configured yet</h2>
      <p>
        The owner needs to finish the mail domain setup. Koyo configures Email Routing by itself once a mail domain and an API token are set;
        see the README for the manual settings.
      </p>
    </section>
  {:else if cfg}
    {#if inbox}
      <section class="address-strip" aria-label="Address controls">
        <div class="strip-main">
          <div class="address-row">
            <div
              class="status-pill"
              class:live={wsOpen && !expired}
              class:warn={!expired && remaining < 60}
              class:expired={expired}
              title={expired ? "Expired" : wsOpen ? "Active · Real-time" : "Polling · 8s"}
            >
              <span class="status-dot" aria-hidden="true"></span>
              <span>{expired ? "Expired" : clock}</span>
            </div>
            <code class="address-code">{inbox.address}</code>
            <div class="meta-actions">
              <button
                type="button"
                class="copy-btn"
                class:copied
                onclick={copy}
                aria-label={copied ? "Copied" : "Copy address"}
                title={copied ? "Copied" : "Copy address"}
              >
                {#if copied}
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                {:else}
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                {/if}
              </button>
              <button
                type="button"
                class="btn-subtle"
                onclick={extend}
                disabled={expired}
                aria-label={`Extend +${cfg.defaultTtlMinutes}m`}
                title={`Extend +${cfg.defaultTtlMinutes}m`}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="10" y1="2" x2="14" y2="2" />
                  <line x1="12" y1="14" x2="15" y2="11" />
                  <circle cx="12" cy="14" r="8" />
                </svg>
              </button>
              <button
                type="button"
                class="btn-danger-ghost"
                onclick={discard}
                aria-label="Revoke address"
                title="Revoke address"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="10" />
                  <line x1="4.9" y1="4.9" x2="19.1" y2="19.1" />
                </svg>
              </button>
            </div>
          </div>

          <div class="new-controls">
            <div class="segmented compact" role="group" aria-label="New address lifetime">
              {#each ttlOptions as m}
                <button
                  type="button"
                  class="seg-btn"
                  class:active={ttl === m}
                  aria-pressed={ttl === m}
                  onclick={() => (ttl = m)}
                >
                  {m}m
                </button>
              {/each}
            </div>
            <button
              type="button"
              class="btn-primary compact"
              onclick={generate}
              disabled={busy}
              aria-label={busy ? "Creating address" : "New address"}
              title={busy ? "Creating address" : "New address"}
            >
              {#if busy}
                <span class="spinner" aria-hidden="true"></span>
              {:else}
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              {/if}
            </button>
          </div>
        </div>

        <div class="ttl-track" aria-hidden="true">
          <div
            class="ttl-fill"
            class:warn={!expired && remaining < 60}
            class:expired={expired}
            style="width: {ttlProgress}%"
          ></div>
        </div>
      </section>
    {:else}
      <section class="solo-hero" aria-label="Address controls">
        <div class="hero-intro">
          <h2>Create a throw-away address</h2>
        </div>

        <div class="solo-controls">
          <div class="ttl-picker">
            <span class="ttl-label" id="ttl-group-label">Lifetime</span>
            <div class="segmented" role="group" aria-labelledby="ttl-group-label">
              {#each ttlOptions as m}
                <button
                  type="button"
                  class="seg-btn"
                  class:active={ttl === m}
                  aria-pressed={ttl === m}
                  onclick={() => (ttl = m)}
                >
                  {m}m
                </button>
              {/each}
            </div>
          </div>

          <button type="button" class="btn-primary" onclick={generate} disabled={busy}>
            {#if busy}
              <span class="spinner" aria-hidden="true"></span>
              Creating…
            {:else}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
              Generate address
            {/if}
          </button>
        </div>
      </section>
    {/if}

    {#if inbox}
      <section class="workspace" class:has-selection={selected !== null} aria-label="Mailbox">
        <aside class="pane-list" aria-label="Message list">
          <div class="pane-header">
            <div class="pane-title">
              <h2>Inbox</h2>
              <span class="msg-count">{messages.length}</span>
            </div>
            {#if !wsOpen && !expired}
              <span class="poll-note">checking every 8s</span>
            {/if}
          </div>

          {#if messages.length === 0}
            <div class="list-empty">
              <div class="empty-radar" class:paused={expired} aria-hidden="true">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="2" y="4" width="20" height="16" rx="3" />
                  <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
                </svg>
              </div>
              <p class="empty-title">{expired ? "This address has expired." : "Waiting for mail…"}</p>
              {#if expired}
                <p class="empty-hint">Generate a new address above to continue receiving mail.</p>
              {/if}
            </div>
          {:else}
            <ul class="msg-list">
              {#each messages as m (m.id)}
                {@const unread = !readIds.has(m.id)}
                <li>
                  <button type="button" class="msg-item" class:active={selected === m.id} class:unread onclick={() => open(m.id)}>
                    <span class="avatar tone-{senderTone(m.from)}" aria-hidden="true">{senderInitial(m.from)}</span>
                    <span class="msg-body">
                      <span class="msg-top">
                        <span class="msg-subject-wrap">
                          {#if unread}
                            <span class="unread-dot" aria-hidden="true"></span>
                          {/if}
                          <strong class="msg-subject">{m.subject || "(no subject)"}</strong>
                        </span>
                        <time class="msg-time">{fmtTime(m.receivedAt)}</time>
                      </span>
                      <span class="msg-bottom">
                        <span class="msg-from">{senderName(m.from)}</span>
                        <span class="msg-size">{fmtSize(m.size)}</span>
                      </span>
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </aside>

        <div class="pane-reader" aria-label="Message content">
          {#if selected !== null}
            <div class="mobile-bar">
              <button type="button" class="back-btn" onclick={backToList}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
                Back to inbox
              </button>
            </div>
          {/if}

          {#if mail}
            <div class="mail-header">
              <div class="mail-title-row">
                <h2>{mail.subject}</h2>
              </div>

              <dl class="mail-meta">
                <div>
                  <dt>From</dt>
                  <dd>{mail.from || "—"}</dd>
                </div>
                <div>
                  <dt>To</dt>
                  <dd>{mail.to || inbox.address}</dd>
                </div>
                {#if mail.date}
                  <div>
                    <dt>Date</dt>
                    <dd>{new Date(mail.date).toLocaleString()}</dd>
                  </div>
                {/if}
              </dl>

              {#if mail.attachments.length}
                <div class="attachments">
                  <span class="att-label">Attachments ({mail.attachments.length})</span>
                  <div class="att-list">
                    {#each mail.attachments as a}
                      <a class="att-pill" href={a.url} download={a.name}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                        </svg>
                        <span>{a.name}</span>
                        <small>{Math.ceil(a.size / 1024)} KB</small>
                      </a>
                    {/each}
                  </div>
                </div>
              {/if}
            </div>

            <div class="frame-wrap">
              <iframe title="message" sandbox="" srcdoc={mail.doc}></iframe>
            </div>
          {:else if selected}
            <div class="reader-skeleton" aria-label="Loading message">
              <div class="skel skel-title"></div>
              <div class="skel skel-line"></div>
              <div class="skel skel-line short"></div>
              <div class="skel skel-box"></div>
            </div>
          {:else}
            <div class="reader-empty">
              <div class="reader-empty-icon" aria-hidden="true">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
                  <polyline points="22,6 12,13 2,6" />
                </svg>
              </div>
              <p class="empty-title">No message selected</p>
            </div>
          {/if}
        </div>
      </section>
    {/if}
  {/if}
  </main>
  <footer class="foot">
    <a href="https://github.com/huzky-v/koyo" target="_blank" rel="noopener noreferrer" aria-label="Koyo on GitHub">
      <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" /></svg>
      <span>Huzky, {new Date().getFullYear()}</span>
    </a>
  </footer>
</div>

<style>
  .foot {
    flex: 0 0 auto;
    display: flex;
    justify-content: center;
    padding: 18px 0 4px;
    font-size: 12px;
    color: var(--ink-subtle);
  }

  .foot a {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: inherit;
    text-decoration: none;
    opacity: 0.7;
    transition: opacity 150ms ease, color 150ms ease;
  }

  .foot a:hover,
  .foot a:focus-visible {
    opacity: 1;
    color: var(--ink-muted);
  }

  .shell {
    position: relative;
    max-width: 1100px;
    min-height: 100vh;
    margin: 0 auto;
    padding: 20px 20px 16px;
    display: flex;
    flex-direction: column;
  }

  .stage {
    flex: 1;
    display: flex;
    flex-direction: column;
    padding-top: 12vh;
    transition: padding-top 500ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .stage.active {
    padding-top: 0;
  }

  .banner {
    width: 100%;
    max-width: 480px;
    aspect-ratio: 10 / 3;
    max-height: 170px;
    margin: 0 auto 8px;
    visibility: hidden;
    transition: max-height 500ms cubic-bezier(0.22, 1, 0.36, 1), margin 500ms ease;
  }

  .banner.hidden {
    max-height: 0;
    margin-bottom: 0;
  }

  .logo {
    position: absolute;
    z-index: 1;
    top: calc(var(--stage-top, 80px) + 12vh);
    left: 50%;
    width: 480px;
    max-width: calc(100% - 40px);
    transform: translateX(-50%);
  }

  .logo.mini {
    top: calc(var(--topbar-mid, 36px) - 22.5px);
    left: 20px;
    width: 150px;
    transform: none;
  }

  .logo.ready {
    transition: top 500ms cubic-bezier(0.22, 1, 0.36, 1), left 500ms cubic-bezier(0.22, 1, 0.36, 1),
      width 500ms cubic-bezier(0.22, 1, 0.36, 1), transform 500ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  @media (prefers-reduced-motion: reduce) {
    .logo.ready {
      transition: none;
    }
  }

  .logo img {
    width: 100%;
    height: auto;
    display: block;
  }

  .banner-dark,
  :global(html[data-theme="dark"]) .banner-light {
    display: none !important;
  }

  :global(html[data-theme="dark"]) .banner-dark {
    display: block !important;
  }

  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(12px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .icon-only {
    padding: 7px 9px;
  }

  /* Top navigation bar */
  .topbar {
    min-height: 44px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 12px;
  }

  .top-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .nav-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: var(--radius-pill);
    border: 1px solid var(--border);
    background: transparent;
    color: var(--ink-secondary);
    font-size: 0.84rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .nav-pill:hover {
    background: var(--tint);
    border-color: var(--border-strong);
    color: var(--ink);
  }

  /* Alert */
  .alert {
    display: flex;
    align-items: center;
    gap: 10px;
    background: var(--alert-bg);
    color: var(--alert-ink);
    border: 1px solid rgba(220, 38, 38, 0.22);
    border-radius: var(--radius-md);
    padding: 10px 14px;
    margin-bottom: 14px;
    font-size: 0.9rem;
    font-weight: 500;
  }

  .alert span {
    flex: 1;
  }

  .alert-close {
    background: transparent;
    border: 0;
    color: inherit;
    font-size: 1.25rem;
    line-height: 1;
    cursor: pointer;
    padding: 0 4px;
    opacity: 0.7;
  }

  .alert-close:hover {
    opacity: 1;
  }

  /* Auth & unconfigured flows (open on canvas) */
  .auth-flow {
    width: 100%;
    max-width: 380px;
    margin: 28px auto;
    display: grid;
    gap: 18px;
    animation: rise 400ms ease both;
  }

  .auth-header {
    display: flex;
    align-items: center;
    gap: 14px;
  }

  .auth-badge {
    width: 42px;
    height: 42px;
    border-radius: 11px;
    background: var(--accent-soft);
    color: var(--accent);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }

  .auth-copy {
    display: grid;
    gap: 2px;
    min-width: 0;
  }

  .auth-flow h2 {
    margin: 0;
    font-size: 1.2rem;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.3;
    color: var(--ink);
  }

  .auth-flow p {
    margin: 0;
    color: var(--ink-muted);
    font-size: 0.92rem;
    line-height: 1.55;
  }

  .auth-field {
    display: grid;
    gap: 6px;
  }

  .auth-label {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--ink-secondary);
  }

  .auth-input {
    width: 100%;
    display: block;
    padding: 11px 14px;
    border-radius: 10px;
    border: 1px solid var(--input-border);
    background: var(--input-bg);
    color: var(--ink);
    font-size: 0.95rem;
    line-height: 1.4;
    caret-color: var(--accent);
    transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
  }

  .auth-input::placeholder {
    color: var(--ink-subtle);
    opacity: 1;
  }

  .auth-input:hover:not(:focus):not(:disabled) {
    border-color: var(--input-border-hover);
  }

  .auth-input:focus {
    outline: 2px solid transparent;
    border-color: var(--accent);
    background: var(--input-bg-focus);
    box-shadow: 0 0 0 3px var(--accent-ring);
  }

  /* Solo hero (open on canvas) */
  .solo-hero {
    animation: rise 400ms ease both;
    width: 100%;
    max-width: 560px;
    margin: 10px auto 0;
    text-align: center;
    display: grid;
    gap: 22px;
  }

  .hero-intro h2 {
    margin: 0;
    font-size: 1.45rem;
    font-weight: 700;
    letter-spacing: -0.025em;
  }

  .solo-controls {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
    flex-wrap: wrap;
  }

  /* Active address strip (borderless command bar) */
  .address-strip {
    animation: rise 360ms ease both;
    display: grid;
    gap: 10px;
    padding: 4px 0 14px;
  }

  .strip-main {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
  }

  .address-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1 1 320px;
    flex-wrap: wrap;
  }

  .address-code {
    min-width: 0;
    font-size: 1.2rem;
    font-weight: 600;
    color: var(--ink);
    letter-spacing: -0.015em;
    word-break: break-all;
    line-height: 1.35;
    user-select: all;
  }

  .copy-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: var(--radius-pill);
    border: 1px solid var(--border-strong);
    background: var(--surface);
    color: var(--ink-secondary);
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .copy-btn:hover {
    background: var(--surface-subtle);
    color: var(--ink);
  }

  .copy-btn.copied {
    background: var(--success-soft);
    border-color: transparent;
    color: var(--success);
  }

  .new-controls {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.78rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    padding: 3px 9px;
    border-radius: var(--radius-pill);
    background: var(--warning-soft);
    color: var(--warning);
    flex-shrink: 0;
  }

  .status-pill .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }

  .status-pill.live {
    background: var(--success-soft);
    color: var(--success);
  }

  .status-pill.live .status-dot {
    box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.2);
    animation: pulse-dot 2s infinite;
  }

  .status-pill.warn {
    background: var(--warning-soft);
    color: var(--warning);
  }

  .status-pill.warn .status-dot {
    box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.2);
  }

  .status-pill.expired {
    background: var(--danger-soft);
    color: var(--danger);
  }

  @keyframes pulse-dot {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.45;
    }
  }

  .ttl-track {
    height: 3px;
    border-radius: var(--radius-pill);
    background: var(--surface-muted);
    overflow: hidden;
  }

  .ttl-fill {
    height: 100%;
    border-radius: var(--radius-pill);
    background: linear-gradient(90deg, var(--accent), #fb923c);
    transition: width 600ms linear;
  }

  .ttl-fill.warn {
    background: var(--warning);
  }

  .ttl-fill.expired {
    background: var(--danger);
  }

  .meta-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .btn-subtle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 1px solid var(--border-strong);
    background: transparent;
    color: var(--ink-secondary);
    border-radius: var(--radius-pill);
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .btn-subtle:hover:not(:disabled) {
    background: var(--tint);
    border-color: var(--border-strong);
    color: var(--ink);
  }

  .btn-subtle:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .btn-danger-ghost {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 1px solid color-mix(in srgb, var(--danger) 30%, transparent);
    background: transparent;
    color: var(--danger);
    border-radius: var(--radius-pill);
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .btn-danger-ghost:hover {
    background: var(--danger-soft);
    border-color: color-mix(in srgb, var(--danger) 50%, transparent);
  }

  .ttl-picker {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .ttl-label {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--ink-muted);
  }

  .segmented {
    display: inline-flex;
    padding: 3px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    gap: 2px;
  }

  .segmented.compact {
    padding: 2px;
  }

  .seg-btn {
    border: 0;
    background: transparent;
    color: var(--ink-secondary);
    font-size: 0.82rem;
    font-weight: 600;
    padding: 5px 11px;
    border-radius: var(--radius-pill);
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .segmented.compact .seg-btn {
    font-size: 0.78rem;
    padding: 4px 9px;
  }

  .seg-btn:hover {
    color: var(--ink);
  }

  .seg-btn.active {
    background: var(--surface);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }

  .btn-primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    background: var(--accent);
    color: #fff;
    border: 1px solid var(--accent);
    border-radius: var(--radius-pill);
    padding: 9px 18px;
    font-size: 0.9rem;
    font-weight: 600;
    cursor: pointer;
    box-shadow: var(--accent-shadow);
    transition: background-color 140ms ease, border-color 140ms ease, transform 80ms ease, box-shadow 140ms ease, opacity 140ms ease;
  }

  .btn-primary.compact {
    width: 30px;
    height: 30px;
    padding: 0;
  }

  .btn-primary.full {
    width: 100%;
    min-height: 44px;
    padding: 11px 18px;
    border-radius: 10px;
  }

  .btn-primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
    box-shadow: var(--accent-shadow-hover);
  }

  .btn-primary:active:not(:disabled) {
    transform: translateY(1px);
  }

  .btn-primary:disabled {
    opacity: 0.55;
    box-shadow: none;
    cursor: not-allowed;
  }

  @media (prefers-reduced-motion: reduce) {
    .auth-flow,
    .solo-hero,
    .address-strip {
      animation: none;
    }

    .auth-input,
    .btn-primary {
      transition: none;
    }

    .btn-primary:active:not(:disabled) {
      transform: none;
    }
  }

  .spinner {
    width: 14px;
    height: 14px;
    border: 2px solid rgba(255, 255, 255, 0.35);
    border-top-color: #fff;
    border-radius: 50%;
    animation: spin 700ms linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  /* Split-pane inbox workspace */
  .workspace {
    animation: rise 450ms cubic-bezier(0.22, 1, 0.36, 1) both;
    flex: 1;
    display: grid;
    grid-template-columns: 330px 1fr;
    background: var(--mail-surface);
    border: 1px solid var(--mail-border);
    border-radius: var(--radius-md);
    overflow: hidden;
    min-height: 440px;
  }

  .pane-list {
    border-right: 1px solid var(--mail-border);
    display: flex;
    flex-direction: column;
    background: var(--mail-list-bg);
    min-width: 0;
    min-height: 0;
  }

  .pane-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--mail-border);
    color: var(--mail-ink);
  }

  .pane-title {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .pane-title h2 {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 700;
  }

  .msg-count {
    font-size: 0.74rem;
    font-weight: 700;
    padding: 1px 8px;
    border-radius: var(--radius-pill);
    background: var(--mail-count-bg);
    color: var(--mail-count-ink);
  }

  .poll-note {
    font-size: 0.75rem;
    color: var(--mail-ink-muted);
  }

  .list-empty,
  .reader-empty {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 36px 24px;
    gap: 8px;
  }

  .list-empty {
    /* Compensate for .pane-header height so the empty state aligns vertically with .reader-empty */
    padding-bottom: 82px;
  }

  .empty-radar,
  .reader-empty-icon {
    width: 48px;
    height: 48px;
    border-radius: 12px;
    background: var(--surface-subtle);
    color: var(--mail-ink-muted);
    display: grid;
    place-items: center;
    margin-bottom: 4px;
  }

  .empty-radar:not(.paused) {
    color: var(--accent);
    background: var(--accent-soft);
  }

  .empty-title {
    margin: 0;
    font-size: 0.94rem;
    font-weight: 600;
    color: var(--mail-ink);
  }

  .empty-hint {
    margin: 0;
    font-size: 0.83rem;
    color: var(--mail-ink-muted);
    max-width: 260px;
    word-break: break-word;
  }

  .msg-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    align-content: start;
  }

  .msg-item {
    width: 100%;
    text-align: left;
    display: flex;
    align-items: flex-start;
    gap: 11px;
    padding: 13px 16px;
    border: 0;
    border-bottom: 1px solid var(--mail-border);
    border-radius: 0;
    background: transparent;
    cursor: pointer;
    transition: background-color 120ms ease;
  }

  .msg-item.unread {
    background: var(--mail-row-unread-bg);
  }

  .msg-item:hover {
    background: var(--mail-row-hover-bg);
  }

  .msg-item.active,
  .msg-item.active:hover {
    background: var(--mail-row-active-bg);
    box-shadow: inset 3px 0 0 var(--accent);
  }

  .avatar {
    width: 34px;
    height: 34px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-size: 0.84rem;
    font-weight: 700;
    flex-shrink: 0;
    margin-top: 1px;
  }

  .tone-0 { background: var(--tone-0-bg); color: var(--tone-0-ink); }
  .tone-1 { background: var(--tone-1-bg); color: var(--tone-1-ink); }
  .tone-2 { background: var(--tone-2-bg); color: var(--tone-2-ink); }
  .tone-3 { background: var(--tone-3-bg); color: var(--tone-3-ink); }
  .tone-4 { background: var(--tone-4-bg); color: var(--tone-4-ink); }

  .msg-body {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 3px;
  }

  .msg-top,
  .msg-bottom {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }

  .msg-subject-wrap {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .unread-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    flex-shrink: 0;
    box-shadow: 0 0 0 2px var(--mail-unread-ring);
  }

  .msg-subject {
    font-size: 0.88rem;
    font-weight: 500;
    color: var(--mail-ink-read);
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .msg-item.unread .msg-subject {
    font-weight: 700;
    color: var(--mail-ink);
  }

  .msg-item.active .msg-subject {
    font-weight: 600;
    color: var(--mail-ink);
  }

  .msg-time {
    font-size: 0.74rem;
    color: var(--mail-ink-muted);
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }

  .msg-item.unread .msg-time {
    color: var(--mail-unread-time);
    font-weight: 600;
  }

  .msg-from {
    font-size: 0.8rem;
    color: var(--mail-ink-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .msg-size {
    font-size: 0.72rem;
    color: var(--mail-ink-muted);
    flex-shrink: 0;
  }

  /* Reader pane */
  .pane-reader {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--mail-surface);
  }

  .mobile-bar {
    display: none;
    padding: 10px 14px;
    border-bottom: 1px solid var(--mail-border);
    background: var(--mail-list-bg);
  }

  .back-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border: 1px solid var(--mail-border-strong);
    background: var(--mail-surface);
    color: var(--mail-ink);
    font-size: 0.82rem;
    font-weight: 600;
    padding: 5px 10px;
    border-radius: var(--radius-sm);
    cursor: pointer;
  }

  .mail-header {
    padding: 20px 24px 16px;
    border-bottom: 1px solid var(--mail-border);
    display: grid;
    gap: 10px;
  }

  .mail-title-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .mail-title-row h2 {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 700;
    letter-spacing: -0.015em;
    line-height: 1.35;
    color: var(--mail-ink);
    word-break: break-word;
  }

  .mail-meta {
    margin: 0;
    display: grid;
    gap: 4px;
    font-size: 0.84rem;
  }

  .mail-meta > div {
    display: grid;
    grid-template-columns: 46px 1fr;
    gap: 8px;
    align-items: baseline;
  }

  .mail-meta dt {
    color: var(--mail-ink-muted);
    font-weight: 600;
    font-size: 0.78rem;
  }

  .mail-meta dd {
    margin: 0;
    color: var(--mail-ink-secondary);
    word-break: break-word;
  }

  .attachments {
    display: grid;
    gap: 7px;
    padding-top: 2px;
  }

  .att-label {
    font-size: 0.75rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--mail-ink-muted);
  }

  .att-list {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .att-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 11px;
    border-radius: var(--radius-sm);
    background: var(--mail-att-bg);
    border: 1px solid var(--mail-border-strong);
    color: var(--mail-ink);
    text-decoration: none;
    font-size: 0.82rem;
    font-weight: 600;
    transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
  }

  .att-pill:hover {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--mail-att-hover-ink);
  }

  .att-pill small {
    color: var(--mail-ink-muted);
    font-weight: 500;
  }

  .frame-wrap {
    flex: 1;
    min-height: 0;
    padding: 0;
    background: #ffffff;
    display: flex;
  }

  iframe {
    width: 100%;
    min-height: 0;
    flex: 1;
    border: 0;
    background: #ffffff;
  }

  /* Loading skeleton */
  .reader-skeleton {
    padding: 24px;
    display: grid;
    gap: 14px;
  }

  .skel {
    border-radius: 8px;
    background: linear-gradient(90deg, var(--mail-skel-base) 25%, var(--mail-skel-shine) 50%, var(--mail-skel-base) 75%);
    background-size: 200% 100%;
    animation: shimmer 1.2s infinite linear;
  }

  .skel-title {
    height: 24px;
    width: 58%;
  }

  .skel-line {
    height: 14px;
    width: 42%;
  }

  .skel-line.short {
    width: 28%;
  }

  .skel-box {
    height: 300px;
    margin-top: 8px;
  }

  @keyframes shimmer {
    0% {
      background-position: 200% 0;
    }
    100% {
      background-position: -200% 0;
    }
  }

  /* Responsive */
  @media (max-width: 820px) {
    .workspace {
      grid-template-columns: 280px 1fr;
    }
  }

  @media (max-width: 720px) {
    .shell {
      padding: 14px 12px 12px;
    }

    .auth-flow {
      margin: 16px auto;
    }

    .strip-main {
      flex-direction: column;
      align-items: stretch;
      gap: 10px;
    }

    .address-row {
      flex: 1 1 auto;
      flex-wrap: wrap;
    }

    .meta-actions {
      margin-left: auto;
    }

    .new-controls {
      justify-content: space-between;
    }

    .workspace {
      grid-template-columns: 1fr;
      min-height: 380px;
    }

    .pane-list {
      border-right: 0;
    }

    .workspace.has-selection .pane-list {
      display: none;
    }

    .workspace:not(.has-selection) .pane-reader {
      display: none;
    }

    .mobile-bar {
      display: flex;
      align-items: center;
    }

    .mail-header {
      padding: 14px 16px;
    }
  }
</style>
