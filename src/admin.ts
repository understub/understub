import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { Config, Mode } from './config.ts';
import { PAGE } from './page.ts';
import { parseJson, type Service } from './recorder.ts';
import { exportAll } from './share.ts';
import { hostName, isObject, sha256 } from './util.ts';
import { WIDGET } from './widget.ts';

type SendJson = (req: IncomingMessage, res: ServerResponse, status: number, body: unknown, headers?: OutgoingHttpHeaders) => void;

/** Any port on this machine. */
export const isLocalOrigin = (origin: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

const isLoopback = (host: string) => /^(localhost|127(\.\d+){3}|\[?::1\]?)$/.test(host);

/** The status page and what it can do, under /__understub. */
export function createAdmin({ config, services, status, setMode, forget, isClosing, log }: {
  config: Config;
  services: Service[];
  status: () => object;
  setMode: (svc: Service, mode: Mode) => Promise<void>;
  forget: (svc: Service) => Promise<void>;
  isClosing: () => boolean;
  log: (line: string) => void;
}) {
  /**
   * With a token, whoever has it. Without one, only programs and pages on this machine.
   * `otherApps` also lets in pages of your own apps, for the widget: localhost, and origins listed by name.
   */
  const mayControl = (req: IncomingMessage, otherApps: boolean): boolean => {
    if (config.token) {
      const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      return timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(sha256(config.token)));
    }
    const host = req.headers.host ?? '';
    // Checking Host and Origin stops other websites from reaching a local Understub through the browser.
    const { origin } = req.headers;
    const name = hostName(host);
    // Such as local.example.com, which points to this machine and is listed because the app runs there.
    const known = isLoopback(name) || config.cors.some((o) => URL.canParse(o) && new URL(o).hostname === name);
    return isLoopback(config.host) && known &&
      (origin === undefined || (URL.canParse(origin) && new URL(origin).host === host) ||
        (otherApps && ((config.allowLocalOrigins && isLocalOrigin(origin)) || config.cors.includes(origin))));
  };

  const readSmall = async (req: IncomingMessage): Promise<unknown> => {
    let text = '';
    for await (const c of req) if ((text += c).length > 10_000) return undefined;
    return parseJson(text);
  };

  return async (req: IncomingMessage, res: ServerResponse, path: string, sendJson: SendJson): Promise<void> => {
    const route = `${req.method} ${path.replace(/\/+$/, '')}`;
    if (route === 'GET /__understub') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      res.end(PAGE);
      return;
    }
    if (route === 'GET /__understub/widget.js') {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-cache',
        'cross-origin-resource-policy': 'cross-origin',
        'x-content-type-options': 'nosniff',
      });
      res.end(WIDGET);
      return;
    }
    if (route === 'GET /__understub/health') {
      // The database is left out on purpose: without it, live traffic still works.
      return sendJson(req, res, isClosing() ? 503 : 200, { ok: !isClosing() });
    }
    if (route === 'GET /__understub/status') {
      const canControl = mayControl(req, true);
      const summary = canControl ? status() : {
        services: services.map((s) => ({
          name: s.config.name, mode: s.mode,
          serving: s.mode === 'mock' || (s.mode === 'auto' && s.breaker.open) ? 'mock' : 'live',
        })),
        changes: [], outages: [], database: null,
      };
      return sendJson(req, res, 200, { ...summary, canControl, needsToken: Boolean(config.token) });
    }
    if (!['POST /__understub/mode', 'POST /__understub/forget', 'GET /__understub/export'].includes(route)) {
      return sendJson(req, res, 404, { error: 'understub: no such page' });
    }
    // Downloading everything is more than a widget needs, so other apps' pages cannot.
    if (route.endsWith('/export') && !config.token) {
      return sendJson(req, res, 403, { error: 'understub: configure a token to export recordings' });
    }
    if (!mayControl(req, !route.endsWith('/export'))) {
      const why = config.token ? 'this needs the token from the config' : 'set "token" in the config to do this from another machine';
      return sendJson(req, res, 403, { error: `understub: ${why}` });
    }
    if (route === 'GET /__understub/export') {
      log('* recordings downloaded');
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      for (const line of exportAll(services)) {
        if (res.destroyed) return;
        if (!res.write(line)) await new Promise<void>((ok) => { res.once('drain', ok); res.once('close', ok); });
      }
      res.end();
      return;
    }
    const body = await readSmall(req);
    const svc = isObject(body) ? services.find((s) => s.config.name === body.service) : undefined;
    if (!svc || !isObject(body)) return sendJson(req, res, 400, { error: 'understub: unknown service' });
    if (route.endsWith('/forget')) await forget(svc);
    else {
      if (!['auto', 'live', 'mock'].includes(body.mode)) return sendJson(req, res, 400, { error: 'understub: mode must be auto, live or mock' });
      if (body.mode !== 'mock' && !svc.config.target) return sendJson(req, res, 400, { error: 'understub: this service has no target, so it can only be mocked' });
      await setMode(svc, body.mode);
    }
    sendJson(req, res, 200, status());
  };
}
