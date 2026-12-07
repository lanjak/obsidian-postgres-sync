import { Platform, requestUrl } from "obsidian";
import { nodeRequest, parseJson, type ClientCertSettings, type HttpRequest, type HttpResponse } from "./node-request";

export type { ClientCertSettings, HttpRequest, HttpResponse };

/**
 * Desktop requests go through Node's https module, not requestUrl. Electron's
 * net module (behind requestUrl) cancels the request when the server asks for
 * a client certificate, even when the server only asks (Caddy client_auth
 * verify_if_given). Node answers the request with the configured certificate,
 * or with none. Mobile has no Node, so it keeps requestUrl.
 */
export async function request(settings: ClientCertSettings, req: HttpRequest): Promise<HttpResponse> {
  if (!Platform.isDesktopApp) {
    const res = await requestUrl({ ...req, throw: false });
    return { status: res.status, text: res.text, json: parseJson(res.text) };
  }
  return nodeRequest(settings, req);
}
