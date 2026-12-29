import { artifactBase64 } from "./artifact-limits";
import { check, type Args } from "./shared";

export const ordinaryLimit = 6 * 1024 * 1024;
export const publishLimit = artifactBase64 + 1024 * 1024;

// Read the body once, including when Content-Length is missing or inaccurate.
// MCP shares a route, so verify the parsed method before granting extra space.
export async function readJson(
  req: Request,
  route: "ordinary" | "publish" | "mcp",
) {
  const limit = route === "ordinary" ? ordinaryLimit : publishLimit;
  const declared = Number(req.headers.get("content-length"));
  check(declared <= limit, "Request too large", 413);
  const reader = req.body?.getReader();
  const decoder = new TextDecoder();
  let size = 0,
    text = "";
  if (reader)
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      check(size <= limit, "Request too large", 413);
      text += decoder.decode(value, { stream: true });
    }
  const large = Math.max(size, declared) > ordinaryLimit;
  let body: Args;
  try {
    body = JSON.parse(text + decoder.decode());
  } catch (e) {
    check(!large || route === "publish", "Request too large", 413);
    if (route === "mcp") return null;
    throw e;
  }
  if (large && route === "mcp")
    check(
      body?.method === "tools/call" && body.params?.name === "publish",
      "Request too large",
      413,
    );
  return body;
}
