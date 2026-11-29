import { createApp } from "./routes";
import { handleEmail, type InboundMessage } from "./email";
import { getConfig } from "./config";
import { purge } from "./db";
import { provisionIfStale } from "./provision";
import type { Env, HubStub } from "./types";

export { Hub } from "./hub";

const hubOf = (env: Env) => env.HUB.get(env.HUB.idFromName("hub")) as unknown as HubStub;
const app = createApp(hubOf);

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, env, ctx),

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
    await handleEmail(message as unknown as InboundMessage, env, ctx, () => hubOf(env));
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(getConfig(env).then((cfg) => purge(env.DB, Date.now(), cfg.retentionHours)));
    ctx.waitUntil(provisionIfStale(env).catch(() => {}));
  },
} satisfies ExportedHandler<Env>;
