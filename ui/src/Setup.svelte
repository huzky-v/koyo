<script lang="ts">
  import { onDestroy } from "svelte";
  import { fade, fly } from "svelte/transition";
  import { api, ApiError, runSetup, type SetupResult } from "./api";

  let { onfinished }: { onfinished: () => void | Promise<void> } = $props();

  type Stage = { label: string; status: "running" | "done" | "error" };

  let step = $state<"token" | "details" | "run">("token");
  let busy = $state(false);
  let error = $state("");
  let token = $state("");
  let account = $state("");
  let zones = $state<string[]>([]);
  let mailHost = $state("");
  let access = $state(false);
  let uiMode = $state<"none" | "custom">("none");
  let uiLabel = $state("");
  let uiZone = $state("");
  let passcode = $state("");
  let repeat = $state("");
  let stages = $state<Stage[]>([]);
  let result = $state<SetupResult | null>(null);
  let abort: (() => void) | null = null;

  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const enter = { x: reduced ? 0 : 28, duration: reduced ? 0 : 260 };
  const message = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");
  const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
  const uiHostname = $derived(!access && uiMode === "custom" && uiLabel.trim() && uiZone ? `${uiLabel.trim().toLowerCase()}.${uiZone}` : "");
  const uiValid = $derived(access || uiMode === "none" || (LABEL.test(uiLabel.trim().toLowerCase()) && uiZone !== ""));
  const canFinish = $derived(mailHost.trim() !== "" && uiValid && (access || (passcode.length >= 8 && passcode === repeat)));

  onDestroy(() => abort?.());

  async function check(e: SubmitEvent) {
    e.preventDefault();
    if (busy || !token.trim()) return;
    busy = true;
    error = "";
    try {
      const r = await api.setupVerify(token.trim());
      account = r.account;
      zones = r.zones;
      access = r.access;
      if (!uiZone || !zones.includes(uiZone)) uiZone = zones[0] ?? "";
      if (!mailHost && zones.length === 1) mailHost = zones[0]!;
      step = "details";
    } catch (err) {
      error = message(err);
    } finally {
      busy = false;
    }
  }

  function finish(e: SubmitEvent) {
    e.preventDefault();
    if (busy || !canFinish) return;
    busy = true;
    error = "";
    result = null;
    stages = [];
    step = "run";
    const pass = access ? "" : passcode;
    abort = runSetup(
      { token: token.trim(), mailHost: mailHost.trim(), uiHostname, passcode: pass },
      {
        onStage: (label) => {
          const last = stages[stages.length - 1];
          if (last) last.status = "done";
          stages.push({ label, status: "running" });
        },
        onDone: async (r) => {
          for (const st of stages) st.status = "done";
          if (pass) await api.login(pass).catch(() => {});
          token = "";
          passcode = repeat = "";
          result = r;
          busy = false;
        },
        onError: (m) => {
          const last = stages[stages.length - 1];
          if (last?.status === "running") last.status = "error";
          error = m;
          busy = false;
        },
      },
    );
  }

  function back() {
    abort?.();
    error = "";
    step = "details";
  }
</script>

<section class="setup-flow" aria-label="Setup" aria-busy={busy}>
  {#if busy}
    <div class="bar" aria-hidden="true"></div>
  {/if}
  <div class="head">
    <h2>Set up Koyo</h2>
    <p class="steps">Step {step === "token" ? 1 : step === "details" ? 2 : 3} of 3</p>
  </div>

  {#if error && step !== "run"}
    <div class="alert" role="alert" transition:fade={{ duration: reduced ? 0 : 150 }}>{error}</div>
  {/if}

  {#key step}
    <div class="pane" in:fly={enter}>
      {#if step === "token"}
        <form onsubmit={check}>
          <p>
            <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">Create a token</a> with the
            <a href="https://github.com/huzky-v/koyo#permission" target="_blank" rel="noopener noreferrer">required permissions</a>.
          </p>
          <label class="label" for="setup-token">API token</label>
          <input id="setup-token" class="input" type="password" bind:value={token} autocomplete="off" placeholder="API token" required disabled={busy} />
          <button type="submit" class="btn" disabled={busy || !token.trim()}>
            {#if busy}<span class="spinner" aria-hidden="true"></span>Checking…{:else}Check token{/if}
          </button>
        </form>
      {:else if step === "details"}
        <form onsubmit={finish}>
          <p>Token accepted for <strong>{account}</strong>.</p>

          <label class="label" for="setup-mail">Mail domain</label>
          <input id="setup-mail" class="input" list="setup-zones" bind:value={mailHost} placeholder="mail.example.com" required />
          <datalist id="setup-zones">{#each zones as z}<option value={z}></option>{/each}</datalist>
          <p class="hint">
            {zones.length ? `Your zones: ${zones.join(", ")}. ` : "The token sees no active zone. "}Use a zone or a subdomain of one; addresses will look like
            <code>abc123@{mailHost || "mail.example.com"}</code>.
          </p>

          {#if !access}
            <fieldset>
              <legend class="label">UI domain</legend>
              <label class="radio"><input type="radio" bind:group={uiMode} value="none" /> No custom domain (use the workers.dev URL)</label>
              <label class="radio"><input type="radio" bind:group={uiMode} value="custom" disabled={zones.length === 0} /> Custom domain</label>
              {#if uiMode === "custom"}
                <div class="domain" in:fly={{ y: reduced ? 0 : -6, duration: reduced ? 0 : 160 }}>
                  <input class="input" bind:value={uiLabel} placeholder="inbox" aria-label="UI subdomain" autocapitalize="off" spellcheck="false" />
                  <span class="dot" aria-hidden="true">.</span>
                  <select class="input" bind:value={uiZone} aria-label="UI zone">
                    {#each zones as z}<option value={z}>{z}</option>{/each}
                  </select>
                </div>
                <p class="hint">The web UI is served on this hostname and the workers.dev URL is turned off.</p>
              {/if}
            </fieldset>

            <label class="label" for="setup-pass">Passcode (at least 8 characters)</label>
            <input id="setup-pass" class="input" type="password" bind:value={passcode} autocomplete="new-password" required minlength="8" />
            <label class="label" for="setup-repeat">Repeat the passcode</label>
            <input id="setup-repeat" class="input" type="password" bind:value={repeat} autocomplete="new-password" required minlength="8" />
          {/if}

          <div class="row">
            <button type="button" class="btn ghost" onclick={() => (step = "token")} disabled={busy}>Back</button>
            <button type="submit" class="btn" disabled={busy || !canFinish}>Finish setup</button>
          </div>
        </form>
      {:else}
        <div class="result" aria-live="polite">
          <ol class="progress">
            {#each stages as st (st.label)}
              <li class={st.status} in:fly={{ y: reduced ? 0 : 10, duration: reduced ? 0 : 200 }}>
                {#if st.status === "running"}<span class="spinner dark" aria-hidden="true"></span>
                {:else if st.status === "done"}<span class="mark ok" aria-hidden="true">✓</span>
                {:else}<span class="mark bad" aria-hidden="true">✕</span>{/if}
                <span>{st.label}</span>
              </li>
            {/each}
            {#if stages.length === 0}
              <li class="running"><span class="spinner dark" aria-hidden="true"></span><span>Connecting…</span></li>
            {/if}
          </ol>

          {#if error}
            <div class="alert" role="alert" in:fade={{ duration: reduced ? 0 : 150 }}>{error}</div>
            <button type="button" class="btn" onclick={back}>Back</button>
          {:else if result}
            <div in:fly={{ y: reduced ? 0 : 10, duration: reduced ? 0 : 220 }} class="result">
              {#if !result.provision.ok}
                <div class="alert" role="alert">Saved, but mail routing is not complete yet: {result.provision.error}. Koyo retries automatically.</div>
              {/if}
              {#if result.access || new URL(result.url).host !== location.host}
                <a class="btn" href={result.url}>Open {new URL(result.url).host}</a>
              {:else}
                <button type="button" class="btn" onclick={() => onfinished()}>Open Koyo</button>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/key}
</section>

<style>
  .setup-flow {
    position: relative;
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    max-width: 460px;
    overflow-wrap: anywhere;
    margin: 24px auto;
    display: grid;
    gap: 16px;
  }
  form,
  .result {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    min-width: 0;
  }
  form > *,
  .result > * {
    min-width: 0;
  }
  @media (max-width: 520px) {
    .setup-flow {
      margin: 12px auto;
    }
  }
  .head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }
  h2 {
    margin: 0;
    font-size: 1.2rem;
    color: var(--ink);
  }
  p,
  li {
    margin: 0;
    color: var(--ink-muted);
    font-size: 0.9rem;
    line-height: 1.55;
  }
  .steps,
  .hint {
    font-size: 0.8rem;
    color: var(--ink-subtle);
  }
  li.ok {
    color: var(--success);
  }
  li.warn {
    color: var(--warning);
  }
  li.fail {
    color: var(--danger);
  }
  code {
    word-break: break-all;
    font-size: 0.84em;
    padding: 1px 6px;
    border-radius: 6px;
    background: var(--surface-muted);
    border: 1px solid var(--border);
    color: var(--ink);
  }
  a {
    color: var(--accent);
  }
  fieldset {
    min-width: 0;
    border: 0;
    padding: 0;
    margin: 6px 0 0;
    display: grid;
    gap: 6px;
  }
  .radio {
    display: flex;
    gap: 8px;
    align-items: center;
    font-size: 0.9rem;
    color: var(--ink-secondary);
  }
  .label {
    margin-top: 6px;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--ink-secondary);
  }
  .input {
    width: 100%;
    padding: 11px 14px;
    border-radius: 10px;
    border: 1px solid var(--input-border);
    background: var(--input-bg);
    color: var(--ink);
    font-size: 0.95rem;
    box-sizing: border-box;
    min-width: 0;
  }
  .input:focus {
    outline: 2px solid var(--accent-ring);
    border-color: var(--accent);
  }
  .domain {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .domain .input {
    flex: 1 1 0;
    min-width: 0;
  }
  .dot {
    color: var(--ink-muted);
    font-weight: 700;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 8px;
  }
  .btn {
    display: inline-flex;
    justify-content: center;
    align-items: center;
    margin-top: 8px;
    min-height: 44px;
    padding: 10px 18px;
    border-radius: 10px;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: #fff;
    font-size: 0.9rem;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    flex: 1;
    box-sizing: border-box;
    max-width: 100%;
    text-align: center;
  }
  .row .btn {
    margin-top: 0;
  }
  .btn.ghost {
    background: transparent;
    color: var(--ink-secondary);
    border-color: var(--border-strong);
    flex: 0 0 auto;
  }
  .btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .alert {
    background: var(--alert-bg);
    color: var(--alert-ink);
    border: 1px solid rgba(220, 38, 38, 0.22);
    border-radius: var(--radius-md);
    padding: 10px 14px;
    font-size: 0.88rem;
  }

  .pane {
    min-width: 0;
  }
  .bar {
    height: 3px;
    border-radius: 999px;
    background: var(--accent-soft);
    overflow: hidden;
    position: relative;
  }
  .bar::after {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    width: 40%;
    background: var(--accent);
    border-radius: 3px;
    animation: slide 1.1s ease-in-out infinite;
  }
  @keyframes slide {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(260%);
    }
  }
  .spinner {
    width: 15px;
    height: 15px;
    margin-right: 8px;
    flex: 0 0 auto;
    border-radius: 50%;
    border: 2px solid rgba(255, 255, 255, 0.4);
    border-top-color: #fff;
    animation: spin 0.7s linear infinite;
  }
  .spinner.dark {
    margin-right: 0;
    border-color: var(--accent-soft);
    border-top-color: var(--accent);
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .progress {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .progress li {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--ink-secondary);
    font-size: 0.92rem;
  }
  .progress li.running {
    color: var(--ink);
    font-weight: 600;
  }
  .progress li.error {
    color: var(--danger);
  }
  .mark {
    width: 15px;
    flex: 0 0 auto;
    text-align: center;
    font-weight: 700;
  }
  .mark.ok {
    color: var(--success);
  }
  .mark.bad {
    color: var(--danger);
  }
  @media (prefers-reduced-motion: reduce) {
    .bar::after,
    .spinner {
      animation-duration: 2.4s;
    }
  }
</style>
