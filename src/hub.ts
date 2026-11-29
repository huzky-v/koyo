import { DurableObject } from "cloudflare:workers";

/**
 * Single hub that fans new-mail events out to browsers. Uses the WebSocket Hibernation API and
 * stores nothing, so it is billed only while handling events. D1 stays the source of truth.
 */
export class Hub extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const address = request.headers.get("x-koyo-address");
    if (!address || request.headers.get("upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [address]);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    return new Response(null, { status: 101, webSocket: client });
  }

  async broadcast(address: string, payload: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets(address)) {
      try {
        ws.send(payload);
      } catch {
        // socket already closing
      }
    }
  }

  webSocketMessage(): void {}

  webSocketClose(ws: WebSocket, code: number): void {
    try {
      ws.close(code === 1005 ? 1000 : code);
    } catch {
      // already closed
    }
  }
}
