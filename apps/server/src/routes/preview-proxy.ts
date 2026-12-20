import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import replyFrom from "@fastify/reply-from";
import type { FastifyInstance } from "fastify";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import {
  PREVIEW_ACCESS_PATH,
  type PreviewAccess,
  safePath,
  withoutPass,
} from "../services/preview-access.js";
import type { PreviewIdle } from "../services/preview-idle.js";
import type { PreviewRouter } from "../services/preview-router.js";

/**
 * Serves previews on their own hostnames, in front of every other route.
 *
 * A request for `shop-a1b2c3.example.com` is not a request for Zelyq: it is a
 * request for that project's dev server, which is listening on loopback on a
 * port only Zelyq knows. So the match happens on the hostname, before routing,
 * and the request is forwarded verbatim.
 *
 * Three details are what make this work with real dev servers rather than in
 * principle:
 *
 * - **The upstream Host header is the loopback address, not the public one.**
 *   Vite, Next and CRA all refuse a request whose `Host` they do not
 *   recognise (`server.allowedHosts`), and the refusal looks like a Zelyq
 *   bug. The real hostname travels on `X-Forwarded-Host`, as a proxy should.
 * - **The live-reload WebSocket is proxied too.** Without it the page loads
 *   and then never updates, which is worse than not working at all, because
 *   it looks like the agent stopped doing anything.
 * - **A preview that is not running gets a page, not a dead socket.** On a
 *   shared instance a preview stops when nobody is watching it, so "start it
 *   again from the project" is the most common thing a visitor needs to be
 *   told.
 */
export async function registerPreviewProxy(
  app: FastifyInstance,
  deps: {
    router: PreviewRouter;
    /** Unused previews stop and wake on a visit (preview-idle.ts); absent: neither. */
    idle?: Pick<PreviewIdle, "seen" | "wake" | "wakeInProgress">;
    /**
     * Who may open a private preview (preview-access.ts). Without it, a
     * private preview is refused to everyone: never served on a guess.
     */
    access?: Pick<PreviewAccess, "admits" | "redeem" | "signInAddress">;
  },
): Promise<void> {
  // Registered even with no preview domain yet: it can be set later from the
  // admin portal, and until then no host matches and every request passes by.
  await app.register(replyFrom, { undici: { connections: 64, pipelining: 1 } });

  app.addHook("onRequest", async (request, reply) => {
    if (!deps.router.isPreviewHost(request.hostname)) {
      // Under the preview domain but not a preview name: never the app.
      if (deps.router.isUnderPreviewDomain(request.hostname)) {
        return reply.status(404).type("text/html").send(notRunningPage());
      }
      return;
    }

    // Back from Zelyq with a ticket: traded for a pass on this name, then on to the page.
    if (request.url.split("?")[0] === PREVIEW_ACCESS_PATH) {
      const query = new URL(request.url, "http://preview").searchParams;
      const project = await deps.router.projectFor(request.hostname);
      const granted =
        project && deps.access ? deps.access.redeem(query.get("ticket") ?? "", project.id) : null;
      if (!granted) {
        return reply
          .status(403)
          .header("cache-control", "no-store")
          .type("text/html")
          .send(privatePage("This link has expired. Open the preview again from Zelyq."));
      }
      return reply
        .status(302)
        .header("cache-control", "no-store")
        .header("set-cookie", granted.cookie(deps.router.https))
        .header("location", safePath(query.get("to") ?? "/"))
        .send();
    }

    const target = await deps.router.resolve(request.hostname);

    // A private preview: only a visitor with a pass, whose person is still in the
    // team, gets anything, a running preview or a woken one. Checked before both.
    const page = isPageVisit(request.headers);
    const project =
      target?.project ?? (page ? await deps.router.projectFor(request.hostname) : null);
    if (
      project?.previewAccess === "team" &&
      !(deps.access && (await deps.access.admits(request.headers.cookie, project.id)))
    ) {
      const signIn = page ? await deps.access?.signInAddress(project.id, request.url) : null;
      if (signIn) {
        return reply
          .status(302)
          .header("cache-control", "no-store")
          .header("location", signIn)
          .send();
      }
      return reply
        .status(page ? 403 : 401)
        .header("cache-control", "no-store")
        .type(page ? "text/html" : "text/plain")
        .send(
          page
            ? privatePage("This preview is private: only its team can open it, signed in to Zelyq.")
            : "This preview is private: open it from Zelyq, signed in.",
        );
    }

    if (!target) {
      // A preview stopped for being unused starts again when someone opens
      // it — a page load, never a dev server's own reconnect ping.
      // Only a page visit looks the app up: a dev server's reconnect pings (about one a second
      // from an open tab) must not each cost a database read.
      if (!isPageVisit(request.headers)) {
        return reply.status(404).type("text/html").send(notRunningPage());
      }
      const project = await deps.router.projectFor(request.hostname);
      let woken = "no";
      if (deps.idle && project) {
        woken = await deps.idle.wake(project.id);
        if (woken === "starting") {
          deps.router.forget(request.hostname);
          return reply.status(503).header("retry-after", "3").type("text/html").send(wakingPage());
        }
      }
      // A real app's preview is often only restarting (the agent restarts it while it works):
      // the page checks again for a while, so the preview panel is not left on it. Not when it
      // just failed to start: checking again would start it again, and fail, for as long as the
      // tab stays open.
      return reply
        .status(404)
        .type("text/html")
        .send(notRunningPage({ checksAgain: Boolean(project) && woken !== "failed" }));
    }
    if (!isReconnectPing(request.headers)) deps.idle?.seen(target.project.id);
    // Waking: its record is written before its dev server listens, so until
    // the start is done a person keeps the page that reloads itself.
    const waking = Boolean(deps.idle?.wakeInProgress(target.project.id));
    if (waking && isPageVisit(request.headers)) {
      return reply.status(503).header("retry-after", "3").type("text/html").send(wakingPage());
    }

    // Awaited, then taken over if it is not finished. A visitor who leaves while the body is
    // still streaming (a reload during Expo's first bundle) ends the wait without an error and
    // with the reply unsent: Fastify would carry on into Zelyq's own routes and answer a second
    // time on top of the dev server's answer, and the error that raises stopped the whole
    // server on production. Taken over, the request ends here, whatever happens to it next.
    await reply.from(`http://127.0.0.1:${target.port}${request.url}`, {
      rewriteRequestHeaders: (original, { cookie, ...headers }) => {
        // The pass is Zelyq's, not the app's: its own code never sees it.
        const kept = withoutPass(cookie as string | undefined);
        return {
          ...headers,
          ...(kept === undefined ? {} : { cookie: kept }),
          host: `127.0.0.1:${target.port}`,
          // The page's own requests say they come from the preview's address, which the dev
          // server, told it is at 127.0.0.1, takes for another site: Expo refused them
          // ("Unauthorized request from https://shop-a1b2c3…"), the app's sign-in among them.
          // From the preview's own page, the origin is the one the dev server is told it has.
          ...(sameSite(headers.origin, original.headers.host)
            ? { origin: `http://127.0.0.1:${target.port}` }
            : {}),
          "x-forwarded-host": original.headers.host ?? "",
          "x-forwarded-proto": original.protocol,
        };
      },
      // A dev server compiling on demand can take a while on the first
      // request of a cold project.
      retriesCount: 0,
      // The record said "port 4380", and nothing answers there: the dev
      // server has gone — stopped, crashed, or taken down with a restart.
      // A visitor should read that, not a connection error.
      onError: (errorReply, { error }) => {
        deps.router.forget(request.hostname);
        // undici reports the socket failure on the cause as often as on the
        // error itself, so both are read, and the message as a last resort.
        const failure = error as { code?: string; cause?: { code?: string }; message?: string };
        const code = failure.code ?? failure.cause?.code ?? "";
        const gone =
          code === "ECONNREFUSED" ||
          code === "ECONNRESET" ||
          /ECONNREFUSED|ECONNRESET/.test(failure.message ?? "");
        if (gone) {
          if (deps.idle?.wakeInProgress(target.project.id) && isPageVisit(request.headers)) {
            void errorReply
              .status(503)
              .header("retry-after", "3")
              .type("text/html")
              .send(wakingPage());
            return;
          }
          void errorReply
            .status(404)
            .type("text/html")
            .send(notRunningPage({ checksAgain: isPageVisit(request.headers) }));
          return;
        }
        void errorReply.send(error);
      },
    });
    if (!reply.sent) {
      reply.hijack();
      if (!reply.raw.writableEnded) reply.raw.destroy();
    }
    return reply;
  });

  /**
   * WebSocket upgrades never reach a route handler, so they are taken off the
   * server's own upgrade event.
   *
   * The handler *replaces* the ones already attached rather than joining
   * them: Node hands an upgrade to every listener, so `@fastify/websocket`
   * would also try to answer a preview's live-reload connection, and two
   * handshakes on one socket corrupt the stream — it surfaces as "RSV1 must
   * be clear" on the first frame, which reads like a compression bug and is
   * not one. Anything that is not a preview is passed straight to the
   * listeners that were already there.
   *
   * Done on `onReady`, once every plugin has registered its own.
   */
  app.addHook("onReady", async () => {
    const existing = app.server.listeners("upgrade") as Array<
      (request: IncomingMessage, socket: Duplex, head: Buffer) => void
    >;
    app.server.removeAllListeners("upgrade");

    app.server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const hostname = request.headers.host?.split(":")[0];
      if (!deps.router.isPreviewHost(hostname)) {
        if (deps.router.isUnderPreviewDomain(hostname)) {
          socket.destroy();
          return;
        }
        for (const listener of existing) listener.call(app.server, request, socket, head);
        return;
      }

      void (async () => {
        const target = hostname ? await deps.router.resolve(hostname) : null;
        if (!target) {
          socket.destroy();
          return;
        }
        // A private preview's live-reload socket needs the same pass as its pages.
        if (
          target.project.previewAccess === "team" &&
          !(deps.access && (await deps.access.admits(request.headers.cookie, target.project.id)))
        ) {
          socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        deps.idle?.seen(target.project.id);
        proxyWebSocket(request, socket, head, target.port);
      })();
    });
  });
}

/**
 * Pipes one websocket to another, both ways.
 *
 * The subprotocol is the detail that matters. Vite's live-reload client asks
 * for `vite-hmr`, and Vite's server only completes the handshake when it is
 * asked for. Offered to the upstream as a real subprotocol — not smuggled in
 * as a header, which the socket library ignores and then rejects the
 * server's answer to ("Server sent a subprotocol but none was requested").
 * That one mistake closed every live-reload socket the instant it opened;
 * Vite took the closed socket for a dead server, polled, found the page
 * fine, and reloaded — 159 times in fifteen seconds, measured.
 *
 * The visitor's handshake is completed only once the upstream one has, so
 * the protocol echoed back is the one the dev server actually chose, and
 * anything the dev server says in the meantime (Vite announces itself
 * immediately) is held and delivered rather than lost.
 */
function proxyWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
): void {
  const offered = String(request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter(Boolean);

  const upstream = new WebSocket(`ws://127.0.0.1:${port}${request.url ?? "/"}`, offered, {
    // Same Host rule as for HTTP: the dev server checks it on the socket too.
    headers: { host: `127.0.0.1:${port}` },
  });

  // Each frame keeps its kind. Sent on as a plain buffer it becomes binary, and Vite's client,
  // which reads text, fails on every update: the preview never reloads after an edit.
  const held: Array<{ data: RawData; binary: boolean }> = [];
  let client: WebSocket | null = null;
  upstream.on("message", (data: RawData, binary: boolean) => {
    if (client && client.readyState === WebSocket.OPEN) client.send(data, { binary });
    else held.push({ data, binary });
  });

  upstream.once("error", () => socket.destroy());
  upstream.once("open", () => {
    const server = new WebSocketServer({
      noServer: true,
      handleProtocols: () => upstream.protocol || false,
    });
    // The real `head`, not an empty buffer: a client that sends its first
    // frame in the same packet as the upgrade has those bytes here.
    server.handleUpgrade(request, socket, head, (accepted: WebSocket) => {
      client = accepted;
      for (const frame of held.splice(0)) accepted.send(frame.data, { binary: frame.binary });
      const close = () => {
        accepted.close();
        upstream.close();
      };
      accepted.on(
        "message",
        (data: RawData, binary: boolean) =>
          upstream.readyState === WebSocket.OPEN && upstream.send(data, { binary }),
      );
      accepted.on("close", close);
      upstream.on("close", close);
      accepted.on("error", close);
      upstream.on("error", close);
    });
  });
}

/** Whether a request's Origin is the preview's own address (not another site's). */
function sameSite(origin: string | string[] | undefined, host: string | undefined): boolean {
  if (typeof origin !== "string" || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** A person opening the page, not a script asking for something in it. */
function isPageVisit(headers: Record<string, string | string[] | undefined>): boolean {
  const mode = headers["sec-fetch-mode"];
  if (typeof mode === "string") return mode === "navigate";
  return String(headers.accept ?? "").includes("text/html");
}

/** What Vite's client sends, over and over, while its server is gone. */
function isReconnectPing(headers: Record<string, string | string[] | undefined>): boolean {
  return String(headers.accept ?? "").includes("text/x-vite-ping");
}

/** Shown while a preview stopped for being unused starts again; reloads itself. */
function wakingPage(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="refresh" content="3" />
    <title>Starting…</title>
    <style>
      body { font: 16px/1.6 system-ui, sans-serif; margin: 0; display: grid;
             place-items: center; min-height: 100vh; background: #0b0b0c; color: #e7e7ea; }
      div { max-width: 28rem; padding: 2rem; }
      h1 { font-size: 1.1rem; margin: 0 0 .5rem; }
      p { margin: 0; color: #a1a1aa; }
    </style>
  </head>
  <body>
    <div>
      <h1>Starting this app…</h1>
      <p>It was stopped because nobody used it for a while. This page reloads by itself
         in a few seconds.</p>
    </div>
  </body>
</html>`;
}

/** Shown to a visitor a private preview is not for. Says nothing about the app. */
function privatePage(message: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Private preview</title>
    <style>
      body { font: 16px/1.6 system-ui, sans-serif; margin: 0; display: grid;
             place-items: center; min-height: 100vh; background: #0b0b0c; color: #e7e7ea; }
      div { max-width: 28rem; padding: 2rem; }
      h1 { font-size: 1.1rem; margin: 0 0 .5rem; }
      p { margin: 0; color: #a1a1aa; }
    </style>
  </head>
  <body>
    <div>
      <h1>Private preview</h1>
      <p>${message}</p>
    </div>
  </body>
</html>`;
}

function notRunningPage({ checksAgain = false }: { checksAgain?: boolean } = {}): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Preview not running</title>
    <style>
      body { font: 16px/1.6 system-ui, sans-serif; margin: 0; display: grid;
             place-items: center; min-height: 100vh; background: #0b0b0c; color: #e7e7ea; }
      div { max-width: 28rem; padding: 2rem; }
      h1 { font-size: 1.1rem; margin: 0 0 .5rem; }
      p { margin: 0; color: #a1a1aa; }
    </style>
  </head>
  <body>
    <div>
      <h1>This preview is not running</h1>
      <p>Open the project in Zelyq and start its preview again. Previews stop
         on their own when nobody is watching them, and start in a few seconds.${
           checksAgain ? " This page checks again by itself and shows the app when it is back." : ""
}</p>
    </div>
    ${checksAgain ? CHECK_AGAIN_SCRIPT : ""}
  </body>
</html>`;
}

/**
 * Reloads every 4 seconds for about a minute, then stops: long enough for a restart, never an
 * endless loop on a preview that stays down. The count lives in the tab and starts again after a
 * quiet two minutes, so a later restart gets its own minute.
 */
const CHECK_AGAIN_SCRIPT = `<script>
      (function () {
        var key = "zelyq-preview-check", now = Date.now(), state = { n: 0, at: now };
        try { state = JSON.parse(sessionStorage.getItem(key)) || state; } catch (e) {}
        if (now - state.at > 120000) state = { n: 0, at: now };
        if (state.n >= 15) return;
        state.n += 1; state.at = now;
        try { sessionStorage.setItem(key, JSON.stringify(state)); } catch (e) { return; }
        setTimeout(function () { location.reload(); }, 4000);
      })();
    </script>`;
