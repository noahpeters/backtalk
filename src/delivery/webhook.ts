import { check, type Env, uid } from "../shared";

export interface Destination {
  url: string;
  secret: string;
  previous?: string;
  rotateUntil?: number;
}

const encoder = new TextEncoder();
const bytes = (data: string) =>
  Uint8Array.from(atob(data), (x) => x.charCodeAt(0));
const base64 = (data: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(data)));

export class EndpointError extends Error {
  readonly code = -32015;
  readonly data: { reason: string };
  constructor(reason: string) {
    super("Unable to verify callback");
    this.data = { reason };
  }
}

// Never allow subscribers to select arbitrary networks. Operator-controlled DNS
// plus Workers' public Internet fetch only. No private service bindings.
export function target(env: Env, value: string) {
  const url = URL.parse(value);
  const hosts = (env.WEBHOOK_HOSTS || "")
    .split(",")
    .map((v) => v.trim().toLowerCase());
  if (
    !url ||
    value.includes("#") ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(url.hostname) ||
    /\.(?:local|localhost|internal|home|lan)$/.test(url.hostname)
  ) {
    throw new EndpointError("forbidden_destination");
  }
  if (!hosts.includes(url.hostname)) {
    console.warn({ event: "forbidden_destination", host: url.hostname });
    throw new EndpointError("forbidden_destination");
  }
  return url.href;
}

export function validSecret(value: string) {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    const raw = bytes(value.slice(6));
    return (
      raw.length >= 24 &&
      raw.length <= 64 &&
      base64(raw).replace(/=+$/, "") === value.slice(6).replace(/=+$/, "")
    );
  } catch {
    return false;
  }
}

async function encryptionKey(env: Env) {
  check(
    env.DELIVERY_SECRET && env.DELIVERY_SECRET.length >= 32,
    "Set DELIVERY_SECRET for callbacks",
    503,
  );
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(env.DELIVERY_SECRET),
  );
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function seal<T = Destination>(env: Env, id: string, value: T) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(id) },
    await encryptionKey(env),
    encoder.encode(JSON.stringify(value)),
  );
  return base64(iv) + "." + base64(ciphertext);
}

export async function open<T = Destination>(
  env: Env,
  id: string,
  ciphertext: string,
): Promise<T> {
  const [iv, data] = ciphertext.split(".");
  const raw = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes(iv), additionalData: encoder.encode(id) },
    await encryptionKey(env),
    bytes(data),
  );
  return JSON.parse(new TextDecoder().decode(raw));
}

async function mac(secret: string, message: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    bytes(secret.slice(6)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", key, encoder.encode(message));
}

export async function post(
  env: Env,
  d: Destination,
  subscription: string,
  id: string,
  body: string,
) {
  const url = target(env, d.url);
  check(encoder.encode(body).byteLength <= 262144, "Webhook too large");
  const time = String(Math.floor(Date.now() / 1000));
  const signed = id + "." + time + "." + body;
  const secrets = [d.secret];
  if (d.previous && Date.now() < (d.rotateUntil || 0)) secrets.push(d.previous);
  const signatures = await Promise.all(
    secrets.map(async (secret) => "v1," + base64(await mac(secret, signed))),
  );
  return fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": time,
      "webhook-signature": signatures.join(" "),
      "X-MCP-Subscription-Id": subscription,
    },
    body,
  });
}

async function echo(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const content = new Uint8Array(4096);
  let n = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > content.length) return null;
      content.set(value, n);
      n += value.length;
    }
    return JSON.parse(new TextDecoder().decode(content.subarray(0, n)))
      .challenge;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function verify(env: Env, d: Destination, id: string) {
  const challenge = uid();
  try {
    const response = await post(
      env,
      { secret: d.secret, url: d.url },
      id,
      "verify_" + uid(),
      JSON.stringify({ type: "verification", challenge }),
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new EndpointError("challenge_failed");
    }
    const value = await echo(response);
    // Web Crypto HMAC verification supplies constant-time comparison in both
    // workerd and Node, without depending on runtime-specific timingSafeEqual.
    const key = await crypto.subtle.importKey(
      "raw",
      bytes(d.secret.slice(6)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    if (
      typeof value !== "string" ||
      !(await crypto.subtle.verify(
        "HMAC",
        key,
        await mac(d.secret, challenge),
        encoder.encode(value),
      ))
    ) {
      throw new EndpointError("challenge_failed");
    }
  } catch (err) {
    if (err instanceof EndpointError) throw err;
    throw new EndpointError(
      err instanceof Error && ["TimeoutError", "AbortError"].includes(err.name)
        ? "timeout"
        : "challenge_failed",
    );
  }
}
