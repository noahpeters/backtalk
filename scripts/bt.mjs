#!/usr/bin/env node
import { readFileSync } from "node:fs";
const [action, arg] = process.argv.slice(2);
if (!/^[a-z_]+$/.test(action || "") || !process.env.BACKTALK_URL)
  throw Error(
    "Usage: BACKTALK_URL=... node scripts/bt.mjs ACTION [JSON or - for stdin]",
  );
const url = new URL(process.env.BACKTALK_URL);
if (
  url.protocol !== "https:" &&
  !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
)
  throw Error("Use HTTPS");
const token = process.env.BACKTALK_TOKEN_FILE
  ? readFileSync(process.env.BACKTALK_TOKEN_FILE, "utf8").trim()
  : process.env.BACKTALK_TOKEN;
if (!token)
  throw Error(
    "Set BACKTALK_TOKEN_FILE to a restricted participant credential file",
  );
const input = JSON.parse(arg === "-" ? readFileSync(0, "utf8") : arg || "{}");
const response = await fetch(new URL("/api/" + action, url), {
  method: "POST",
  redirect: "error",
  headers: {
    authorization: "Bearer " + token,
    "content-type": "application/json",
  },
  body: JSON.stringify(input),
});
const data = await response.json();
console.log(JSON.stringify(data, null, 2));
if (!response.ok) process.exitCode = 1;
