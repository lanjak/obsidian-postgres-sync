import { Platform, requestUrl } from "obsidian";
import { nodeRequest, parseJson, type ClientCertSettings, type HttpRequest, type HttpResponse, type NodeModules } from "./node-request";

export type { ClientCertSettings, HttpRequest, HttpResponse };

/**
 * Desktop requests go through Node's https module, not requestUrl. Electron's
 * net module (behind requestUrl) cancels the request when the server asks for
 * a client certificate, even when the server only asks (Caddy client_auth
 * verify_if_given). Node answers the request with the configured certificate,
 * or with none. Mobile has no Node, so it keeps requestUrl.
 */
export async function request(settings: ClientCertSettings, req: HttpRequest): Promise<HttpResponse> {
  // isDesktop, not isDesktopApp: when the desktop app emulates mobile, requests behave as on a phone.
  if (!Platform.isDesktop) {
    const res = await requestUrl({ ...req, throw: false });
    return { status: res.status, text: res.text, json: parseJson(res.text) };
  }
  return nodeRequest(settings, req, nodeModules());
}

/**
 * Node built-ins, desktop only. Obsidian loads plugins as CommonJS with Node's
 * require on desktop; a dynamic import() would go to the browser loader.
 */
function nodeModules(): NodeModules {
  if (!Platform.isDesktop) throw new Error("postgres-sync: Node modules are only available on desktop");
  /* eslint-disable @typescript-eslint/no-require-imports, no-undef -- guarded by the platform check above. */
  const https = require("https") as typeof import("https");
  const { readFile } = require("fs/promises") as typeof import("fs/promises");
  const { homedir } = require("os") as typeof import("os");
  /* eslint-enable @typescript-eslint/no-require-imports, no-undef -- end of the desktop-only Node modules. */
  return { https, readFile, homedir };
}

/** This computer's host name on desktop, for the default device name. */
export function desktopHostName(): string | undefined {
  if (!Platform.isDesktop) return undefined;
  /* eslint-disable-next-line @typescript-eslint/no-require-imports, no-undef -- guarded by the platform check above. */
  const { hostname } = require("os") as typeof import("os");
  return hostname() || undefined;
}
