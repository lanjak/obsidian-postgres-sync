export interface ClientCertSettings {
  /** PEM files for a TLS client certificate. Desktop only; empty means none. */
  clientCertPath: string;
  clientKeyPath: string;
}

export interface HttpRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
}

export interface HttpResponse {
  status: number;
  text: string;
  json: unknown;
}

/** The Node modules nodeRequest() needs. http.ts loads them on desktop only; tests pass them in. */
export interface NodeModules {
  https: typeof import("https");
  readFile: typeof import("fs/promises").readFile;
  homedir: typeof import("os").homedir;
}

export async function nodeRequest(settings: ClientCertSettings, req: HttpRequest, node: NodeModules): Promise<HttpResponse> {
  const { https, readFile, homedir } = node;
  const expandHome = (path: string) => (path.startsWith("~/") ? homedir() + path.slice(1) : path);
  const cert = settings.clientCertPath ? await readFile(expandHome(settings.clientCertPath)) : undefined;
  const key = settings.clientKeyPath ? await readFile(expandHome(settings.clientKeyPath)) : undefined;
  const headers: Record<string, string> = { ...req.headers };
  if (req.contentType) headers["Content-Type"] = req.contentType;
  if (req.body !== undefined) headers["Content-Length"] = String(new TextEncoder().encode(req.body).length);

  return new Promise((resolve, reject) => {
    const r = https.request(req.url, { method: req.method, headers, cert, key }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text, json: parseJson(text) }));
      res.on("error", reject);
    });
    r.on("error", reject);
    if (req.body !== undefined) r.write(req.body);
    r.end();
  });
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

