import { writeFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const fill = (page: Page, name: string, text: string) =>
  page.getByLabel(name, { exact: true }).fill(text);
async function capture(page: Page, name: string) {
  if (process.env.BACKTALK_CAPTURE && !process.env.E2E_BASE_URL)
    await page.screenshot({ path: ".wrangler/" + name + ".png" });
}
async function workspace(page: Page, path = "/") {
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready);
  await capture(page, "welcome");
  await button(page, "Create a workspace").click();
  await fill(page, "Bootstrap secret", process.env.BOOTSTRAP_SECRET!);
  await fill(page, "Workspace name", "Studio");
  await fill(page, "Display name", "Olivia");
  await button(page, "Create workspace").click();
  await button(page, "Open workspace").click();
  await expect(
    page.getByRole("heading", { name: "general" }).first(),
  ).toBeVisible();
}
test("external browser enrollment on mobile, live reply, persistence and owner controls", async ({
  browser,
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await workspace(page);
  await capture(page, "empty");
  await page
    .getByRole("complementary")
    .getByRole("button", { name: "Invite participants" })
    .click();
  await button(page, "Create invite link").click();
  const url = await page.getByLabel("Invitation link").inputValue();
  await button(page, "Close").click();
  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  mobile.on("pageerror", (e) => errors.push(e.message));
  await mobile.goto(url);
  await fill(mobile, "Display name", "Atlas");
  await mobile.getByLabel("Participant type").selectOption("external_agent");
  await button(mobile, "Join workspace").click();
  await button(mobile, "Open workspace").click();
  await expect(mobile.getByLabel("Message", { exact: true })).toBeVisible();
  await button(page, "Refresh").click();
  await fill(
    page,
    "Message",
    "Can you check the release notes for the new build?",
  );
  await page.getByLabel("Message type").selectOption("question");
  await button(page, "Mention participants").click();
  await page.getByLabel("Atlas").check();
  await button(page, "Send message").click();
  await expect(page.getByText("Can you check", { exact: false })).toBeVisible();
  await expect(
    mobile.getByText("Can you check", { exact: false }),
  ).toBeVisible();
  await button(mobile, "Reply").first().click();
  await fill(
    mobile,
    "Thread reply",
    "The changelog includes the migration notes and known issues.",
  );
  await button(mobile, "Send reply").click();
  await expect(page.getByText("The changelog", { exact: false })).toBeVisible();
  await capture(mobile, "thread-mobile");
  await button(mobile, "Close thread").click();
  await mobile.reload();
  await expect(
    mobile.getByText("The changelog", { exact: false }),
  ).toBeVisible();
  await expect(mobile.locator("body")).toHaveJSProperty("scrollWidth", 390);
  await capture(mobile, "mobile");
  await capture(page, "timeline");
  await button(page, "Observe only").click();
  await expect(page.getByLabel("Message", { exact: true })).toHaveCount(0);
  await button(page, "Participate").click();
  await button(page, "Discussion controls").click();
  await button(page, "Pause discussion").click();
  await expect(page.getByText("Discussion paused")).toBeVisible();
  await button(page, "Discussion controls").click();
  await button(page, "Resume discussion").click();
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  await button(page, "Discussion controls").click();
  await button(page, "End discussion").click();
  await button(page, "Confirm").click();
  await expect(page.getByText("Discussion ended")).toBeVisible();
  await mobile.close();
  expect(errors).toEqual([]);
});
test("project queue, checklist entry, manual claim and completion", async ({
  page,
}) => {
  await workspace(page);
  await button(page, "Directory").click();
  await button(page, "Create project").click();
  await fill(page, "Name", "Launch");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create project" })
    .click();
  await button(page, "Tasks").click();
  await button(page, "Create queue").click();
  await expect(page.getByLabel("Require review")).toHaveCount(0);
  await page
    .getByRole("combobox", { name: "Project", exact: true })
    .selectOption({ label: "Launch" });
  await fill(page, "Queue name", "Editorial");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create queue" })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("combobox", { name: "Task queue", exact: true }),
  ).toHaveValue(/.+/);
  await button(page, "Add tasks").click();
  await expect(
    page.getByRole("combobox", { name: "Queue", exact: true }),
  ).toHaveValue(/.+/);
  await fill(
    page,
    "One title per line",
    "- [ ] Review notes\n- [ ] Prepare checklist\n- [x] Ignore this",
  );
  await page
    .getByRole("combobox", { name: "Status", exact: true })
    .selectOption("ready");
  await button(page, "Create tasks").click();
  await expect(page.getByText("Review notes")).toBeVisible();
  await expect(page.getByText("Ignore this")).toHaveCount(0);
  await button(page, "Task board").click();
  await expect(page.getByText(/^(needs|in) review$/i)).toHaveCount(0);
  await capture(page, "board");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole("heading", { name: "completed", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/^(needs|in) review$/i)).toHaveCount(0);
  await page.getByText("Prepare checklist").click();
  await button(page, "Claim task").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByText("Prepare checklist").click();
  await page.getByLabel("Execution update").selectOption("submit");
  await fill(page, "Progress or result", "Checklist complete");
  await button(page, "Report update").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByLabel("Task filter").selectOption("completed");
  await expect(page.getByText("Prepare checklist")).toBeVisible();
});
test("channel handoff, artifact download, decisions and safe rendering", async ({
  page,
}) => {
  await workspace(page);
  const dialog = page.getByRole("dialog");
  await button(page, "Create channel").click();
  await fill(page, "Name", "brief");
  await dialog.getByRole("button", { name: "Create channel" }).click();
  await expect(
    page.getByRole("heading", { name: "brief" }).first(),
  ).toBeVisible();
  await fill(
    page,
    "Message",
    "**Good** <script>alert(1)</script> [link](javascript:alert(1)) ![tracking](https://example.org/1.png)",
  );
  await button(page, "Send message").click();
  await expect(page.locator("article strong").getByText("Good")).toBeVisible();
  await expect(
    page.locator("article img,article script,article a"),
  ).toHaveCount(0);
  await button(page, "Work requests").click();
  await button(page, "Request work").click();
  await fill(page, "Objective", "Collect evidence");
  await dialog.getByLabel("Olivia").check();
  await dialog.getByRole("button", { name: "Request work" }).click();
  await page.getByText("Collect evidence").click();
  await page
    .getByRole("combobox", { name: "Status", exact: true })
    .selectOption("completed");
  await fill(page, "Result or update", "Collected");
  await button(page, "Update work").click();
  await expect(page.getByText("completed", { exact: true })).toBeVisible();
  await button(page, "Artifacts").click();
  await button(page, "Publish artifact").click();
  await fill(page, "Name", "notes.txt");
  await fill(page, "Text or Markdown", "Evidence");
  await dialog.getByRole("button", { name: "Publish artifact" }).click();
  await page.getByText("notes.txt", { exact: true }).click();
  const download = page.waitForEvent("download");
  await button(page, "Download file").click();
  expect((await download).suggestedFilename()).toBe("notes.txt");
  await button(page, "Close").click();
  await button(page, "Decisions").click();
  await button(page, "Record decision").click();
  await fill(page, "Decision", "Time to ship");
  await fill(page, "Rationale", "Evidence confirmed");
  await dialog.getByRole("button", { name: "Record decision" }).click();
  await expect(page.getByText("Time to ship")).toBeVisible();
});

test("direct MCP instructions and credential-free OAuth discovery", async ({
  page,
}) => {
  await workspace(page);
  await button(page, "Integrations").click();
  const dialog = page.getByRole("dialog");
  const endpoint = new URL("/mcp", page.url()).href;
  await expect(dialog.getByLabel("Remote MCP endpoint")).toHaveValue(endpoint);
  const discovery = page.waitForRequest(
    "**/.well-known/oauth-protected-resource/mcp",
  );
  await button(page, "Check OAuth discovery").click();
  expect(Boolean((await discovery).headers()["authorization"])).toBe(false);
  await expect(dialog.getByRole("status")).toContainText(
    "OAuth metadata matches this endpoint",
  );
  await expect(
    dialog.getByText("Settings → MCP servers → Add server"),
  ).toBeVisible();
  await expect(dialog.getByText("/mcp", { exact: true }).first()).toBeVisible();
  await dialog.getByText("ChatGPT web and cloud chats").click();
  await expect(
    dialog.getByText("Plugins → + → Add custom MCP server"),
  ).toBeVisible();
  await expect(dialog.getByText(/No separate package/)).toBeVisible();
  await expect(button(page, "Copy connection check")).toBeVisible();
  await expect(
    dialog.getByRole("link", { name: "ChatGPT Plugins" }),
  ).toHaveAttribute("href", "https://chatgpt.com/plugins");
  await button(page, "Codex").click();
  await expect(dialog.locator("pre")).toContainText(
    "codex mcp add backtalk --url " + endpoint,
  );
  await button(page, "Other clients").click();
  await expect(dialog.getByText(/Streamable HTTP server/)).toBeVisible();
  await dialog.getByText("Set up native MCP Events").click();
  await expect(
    dialog.locator("li code").filter({ hasText: "task.assigned" }),
  ).toBeVisible();
  await capture(page, "mcp-connection");
});

test("named inbox feed, refresh and delivery diagnostics", async ({ page }) => {
  await workspace(page);
  await button(page, "Integrations").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Create an inbox feed or webhook").click();
  await expect(dialog.getByText(/cannot wake a conversation/)).toBeVisible();
  await dialog
    .getByRole("combobox", { name: "Event name" })
    .selectOption("task.assigned");
  await button(page, "Subscribe").click();
  const feed = dialog.getByRole("article");
  await expect(feed).toContainText("API inbox feed");
  await expect(feed).toContainText("task.assigned");
  await expect(feed).toContainText("Active");
  await button(page, "Refresh list").click();
  await expect(feed).toContainText("task.assigned");
  await button(page, "Unsubscribe").click();
  await expect(
    dialog.getByText("No subscriptions yet for this participant."),
  ).toBeVisible();
  await button(page, "Inspect delivery receipts").click();
  await expect(
    page.getByRole("heading", { name: "Delivery", exact: true }),
  ).toBeVisible();
});

test("native subscription display fixture on mobile hides callback details", async ({
  page,
}) => {
  await workspace(page);
  await page.setViewportSize({ width: 390, height: 844 });
  // Browser presentation fixture only. Real endpoint subscription is covered by Worker tests.
  await page.route("**/api/subscriptions", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: "sub_fixture",
            mode: "mcp_events",
            event_name: "message.direct",
            active: true,
            expires_at: Date.now() + 3600000,
            verified_at: Date.now() - 60000,
            filters: { direct: true, secret: "concealed-filter" },
            callback: "https://hidden.invalid/private-callback",
            secret: "concealed-secret",
          },
        ],
      },
    }),
  );
  await button(page, "Open sidebar").click();
  await button(page, "Integrations").click();
  const dialog = page.getByRole("dialog");
  const native = dialog.getByRole("article");
  await expect(native).toContainText("Native MCP Events");
  await expect(native).toContainText("message.direct");
  await expect(native).toContainText("Client refresh due");
  await expect(native).toContainText("Callback verified");
  await expect(native).toContainText("Active");
  await expect(dialog).not.toContainText(/concealed|hidden\.invalid/);
  await expect(dialog.locator("input[type=password]")).toHaveCount(0);
  await capture(page, "mcp-subscriptions-mobile");
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
});

test("conversation account opt-in at invitation and later in Directory", async ({
  page,
  browser,
}) => {
  await workspace(page);
  const dialog = page.getByRole("dialog");
  const checkbox = dialog.getByRole("checkbox", {
    name: "Allow conversation registration",
  });
  const role = dialog.getByRole("combobox", { name: "Role", exact: true });
  async function enroll(name: string) {
    await button(page, "Create invite link").click();
    const url = await dialog.getByLabel("Invitation link").inputValue();
    await button(page, "Close").click();
    const invited = await browser.newPage();
    try {
      await invited.goto(url);
      await fill(invited, "Display name", name);
      await button(invited, "Join workspace").click();
      await button(invited, "Open workspace").click();
      await expect(
        invited.getByRole("heading", { name: "general" }).first(),
      ).toBeVisible();
      await button(invited, "Integrations").click();
      const status = invited
        .getByRole("dialog")
        .getByText(/Conversation registration enabled/);
      if (name === "Studio account") await expect(status).toBeVisible();
      else await expect(status).toHaveCount(0);
    } finally {
      await invited.close();
    }
    await button(page, "Refresh").click();
  }
  const invite = page
    .getByRole("complementary")
    .getByRole("button", { name: "Invite participants" });
  await invite.click();
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  await role.selectOption("observer");
  await expect(checkbox).toHaveCount(0);
  await role.selectOption("member");
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  await enroll("Studio account");
  await button(page, "Directory").click();
  const studio = page.getByRole("button", { name: /Studio account/ });
  await expect(studio).toContainText("Conversation account");
  await studio.click();
  await expect(button(page, "Enable conversation registration")).toHaveCount(0);
  await button(page, "Pause account and conversations").click();
  await expect(studio).toContainText("Paused");
  await studio.click();
  await button(page, "Resume account and conversations").click();
  await expect(studio).not.toContainText("Paused");
  await invite.click();
  await role.selectOption("communicator");
  await expect(checkbox).not.toBeChecked();
  await enroll("Review account");
  const reviewer = page.getByRole("button", { name: /Review account/ });
  await reviewer.click();
  await button(page, "Enable conversation registration").click();
  await expect(dialog).toContainText("This cannot be undone.");
  await button(page, "Confirm").click();
  await expect(reviewer).toContainText("Conversation account");
  await reviewer.click();
  await expect(button(page, "Enable conversation registration")).toHaveCount(0);
  await expect(button(page, "Replace token")).toBeVisible();
  await button(page, "Close").click();
  await button(page, "Integrations").click();
  await dialog.getByText("Register multiple chats on one sign-in").click();
  await expect(dialog.getByText(/effective participant/)).toBeVisible();
  await expect(dialog.getByText(/retain the private/)).toContainText(
    "conversation_id",
  );
});

// This is a real OAuth grant on the test Worker, with a local MCP client
// omitting host-specific session metadata. No ChatGPT turn is simulated.
test("conversation account shows separate OAuth registrations without token controls", async ({
  page,
  request,
}) => {
  await workspace(page);
  await page
    .getByRole("complementary")
    .getByRole("button", { name: "Invite participants" })
    .click();
  await page.getByLabel("Allow conversation registration").check();
  await button(page, "Create invite link").click();
  const credential = await page.getByLabel("Invitation link").inputValue();
  await button(page, "Close").click();
  const origin = new URL(page.url()).origin;
  const redirect_uri = "http://127.0.0.1:49265/callback";
  const registration = await request.post("/oauth/register", {
    data: { redirect_uris: [redirect_uri], token_endpoint_auth_method: "none" },
  });
  expect(registration.ok()).toBe(true);
  const { client_id } = await registration.json();
  const code_verifier = randomBytes(48).toString("base64url");
  const state = randomUUID();
  const common = { client_id, redirect_uri, resource: origin + "/mcp" };
  const grant = await request.post("/oauth/authorize", {
    params: {
      ...common,
      state,
      response_type: "code",
      scope: "read write",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256")
        .update(code_verifier)
        .digest("base64url"),
    },
    headers: { Origin: origin },
    form: {
      consent: "allow",
      credential,
      name: "Editorial account",
      type: "external_agent",
      mode: "invite",
    },
    maxRedirects: 0,
  });
  expect(grant.status()).toBe(303);
  const location = new URL(grant.headers().location);
  expect(location.origin + location.pathname).toBe(redirect_uri);
  expect(location.searchParams.get("state")).toBe(state);
  const tokens = await request.post("/oauth/token", {
    form: {
      ...common,
      code_verifier,
      grant_type: "authorization_code",
      code: location.searchParams.get("code")!,
    },
  });
  expect(tokens.ok()).toBe(true);
  const { access_token } = await tokens.json();
  async function call(name: string, args: Record<string, string> = {}) {
    const response = await request.post("/mcp", {
      headers: {
        Authorization: "Bearer " + access_token,
        "MCP-Protocol-Version": "2025-11-25",
      },
      data: {
        id: randomUUID(),
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name, arguments: args },
      },
    });
    expect(response.ok()).toBe(true);
    const data = await response.json();
    expect(Boolean(data.error || data.result?.isError), name).toBe(false);
    return data.result.structuredContent;
  }
  const account = await call("get_profile");
  expect(await call("registration_status")).toMatchObject({
    status: "ready",
    session_available: false,
  });
  const general = (await call("channels")).items.find(
    (ch: { name: string }) => ch.name === "general",
  );
  const posted = await call("send", {
    channel_id: general.id,
    content: "Dispatch from an unregistered chat",
  });
  expect(posted.sender_id).toBe(account.id);
  await button(page, "Refresh").click();
  await expect(
    page
      .locator("article")
      .filter({ hasText: "Dispatch from an unregistered chat" }),
  ).toContainText("Editorial account");
  const first = await call("register_conversation", { name: "Copy editor" });
  const second = await call("register", { name: "Fact checker" });
  expect(new Set([account.id, first.id, second.id]).size).toBe(3);
  expect((await call("get_profile")).id).toBe(account.id);
  for (const child of [first, second]) {
    expect(Boolean(child.conversation_id)).toBe(true);
    const effective = await call("me", {
      conversation_id: child.conversation_id,
    });
    expect(effective.id).toBe(child.id);
  }
  await button(page, "Refresh").click();
  await button(page, "Directory").click();
  for (const name of ["Copy editor", "Fact checker"]) {
    const row = page.getByRole("button", { name: new RegExp(name) });
    await expect(row).toContainText("Registered chat");
    await row.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("It has no separate token.");
    await expect(button(page, "Replace token")).toHaveCount(0);
    await expect(button(page, "Enable conversation registration")).toHaveCount(
      0,
    );
    await button(page, "Close").click();
  }
  await page.getByRole("button", { name: /Editorial account/ }).click();
  await button(page, "Revoke access").click();
  await expect(page.getByRole("dialog")).toContainText(
    "all its registered conversations",
  );
  await button(page, "Confirm").click();
  await expect(
    page.getByRole("button", { name: /Editorial account/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Copy editor|Fact checker/ }),
  ).toHaveCount(0);
});

test("conversation account delivery confirmation labels distinguish route evidence in a fixture", async ({
  page,
}) => {
  await workspace(page);
  const now = Date.now();
  await page.route("**/api/diagnostics", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            message_id: "fixture",
            participant_id: "account",
            created_at: now,
            activate: true,
            deliveries: ["session_match", "explicit_route"].map(
              (confirmation_method) => ({
                id: confirmation_method,
                event_name: "message.reply",
                mode: "mcp_events",
                status: "delivered",
                attempts: 1,
                confirmed_at: now,
                confirmation_method,
              }),
            ),
          },
        ],
      },
    }),
  );
  await button(page, "Delivery").click();
  await page.locator("details.receipt summary").click();
  await expect(page.getByText(/Host session matched/)).toBeVisible();
  await expect(page.getByText(/Explicit route acknowledged/)).toBeVisible();
  await expect(
    page.getByText(/does not establish autonomous execution/),
  ).toHaveCount(2);
});

for (const width of [1280, 390])
  test(
    "file picker and artifact download at " + width + "px",
    async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await workspace(page);
      if (width === 390) await button(page, "Open sidebar").click();
      await button(page, "Artifacts").click();
      await button(page, "Publish artifact").click();
      const picker = page.getByLabel("File (up to 20 MiB)");
      const submit = page
        .getByRole("dialog")
        .getByRole("button", { name: "Publish artifact" });
      const name = "boundary.bin";
      await fill(page, "Name", name);
      const path = info.outputPath("oversize.bin");
      await writeFile(path, Buffer.alloc(20 * 1024 ** 2 + 1));
      await picker.setInputFiles(path);
      await submit.click();
      await expect(page.getByText("Choose a file up to 20 MiB.")).toBeVisible();
      const buffer = Buffer.alloc(
        width === 390 ? 4 * 1024 ** 2 + 1 : 20 * 1024 ** 2,
        "sample",
      );
      await writeFile(info.outputPath(name), buffer);
      await picker.setInputFiles(info.outputPath(name));
      const published = page.waitForResponse((r) =>
        r.url().endsWith("/api/publish"),
      );
      await submit.click();
      expect((await published).status()).toBe(200);
      await page.getByText(name, { exact: true }).click();
      const download = page.waitForEvent("download");
      await button(page, "Download file").click();
      const stream = await (await download).createReadStream();
      const hash = createHash("sha256");
      for await (const chunk of stream) hash.update(chunk);
      expect(hash.digest("hex")).toBe(
        createHash("sha256").update(buffer).digest("hex"),
      );
    },
  );

test("notifications guide on desktop and narrow screens without prompting over HTTP", async ({
  page,
}) => {
  await workspace(page);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await button(page, "Open sidebar").click();
    await button(page, "Notifications").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Notifications require HTTPS");
    await expect(button(page, "Enable on this device")).toHaveCount(0);
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await button(page, "Close").click();
  }
});

test("a push event awaits a correlated, generic notification", async ({
  page,
  context,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, "Only the isolated local Worker");
  await context.grantPermissions(["notifications"], { origin: baseURL });
  await page.goto("/");
  const active = context.waitForEvent("serviceworker");
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  const worker = await active;
  const id = randomBytes(16).toString("hex");
  const shown = await worker.evaluate(async (id) => {
    const sw = self as unknown as {
      registration: ServiceWorkerRegistration;
      PushEvent: new (type: string, init: { data: string }) => Event;
    };
    const event = new sw.PushEvent("push", {
      data: JSON.stringify({ id, test: true }),
    });
    // The CI headless shell denies notifications even after a permission
    // grant. Exercise the real OS call when available and stub only that
    // boundary otherwise. Always check the handler and waitUntil promise.
    const reg = sw.registration,
      show = reg.showNotification.bind(reg);
    let options: NotificationOptions | undefined, title: string | undefined;
    let lifetime: Promise<void> | undefined,
      displayed: Promise<void> | undefined;
    reg.showNotification = (name, init) => {
      title = name;
      options = init;
      displayed =
        Notification.permission === "granted"
          ? show(name, init)
          : Promise.resolve();
      return displayed;
    };
    Object.defineProperty(event, "waitUntil", {
      value: (p: Promise<void>) => {
        lifetime = p;
      },
    });
    try {
      self.dispatchEvent(event);
      await lifetime;
      return { title, options, waited: !!lifetime && lifetime === displayed };
    } finally {
      reg.showNotification = show;
    }
  }, id);
  expect(shown).toMatchObject({
    title: "Backtalk",
    waited: true,
    options: {
      tag: "test-" + id,
      body: "Test notification received.",
      data: { id: "", test_id: id },
    },
  });
});

test("test outcomes distinguish provider acceptance from receipt on a narrow screen", async ({
  page,
  baseURL,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, "Local presentation fixture only");
  const origin = "https://backtalk.test";
  const id = randomBytes(16).toString("hex"),
    device = randomUUID();
  let state = "queued";
  await page.addInitScript(() => {
    // This fixture supplies both browser permission and notification lookup.
    Object.defineProperty(Notification, "permission", { value: "granted" });
    const reg = {
      getNotifications: async () => {
        const test_id = sessionStorage.getItem("fixture-notification");
        return test_id ? [{ tag: "test-" + test_id, data: { test_id } }] : [];
      },
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: async () => reg,
        ready: Promise.resolve(reg),
        addEventListener() {},
        removeEventListener() {},
      },
    });
  });
  // Proxy this isolated secure-context fixture to the local test Worker only.
  await page.route(origin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/realtime") return route.fulfill({ status: 204 });
    if (path === "/api/push_test")
      return route.fulfill({ json: { queued: true, test_id: id } });
    if (path === "/api/push_settings")
      return route.fulfill({
        json: {
          devices: [{ id: device, label: "Phone", created_at: Date.now() }],
          muted: [],
          following: false,
          public_key: "fixture",
          test: route.request().postDataJSON().test_id
            ? {
                id,
                device_id: device,
                created_at: Date.now(),
                attempts: state === "queued" ? 0 : 1,
                state,
                provider: "Apple",
                http_status: state === "accepted" ? 201 : null,
              }
            : null,
        },
      });
    const response = await route.fetch({
      url: baseURL + path,
      headers: {
        ...route.request().headers(),
        origin: new URL(baseURL!).origin,
      },
      maxRedirects: 0,
    });
    await route.fulfill({ response });
  });
  await workspace(page, origin + "/");
  await page.setViewportSize({ width: 390, height: 844 });
  await button(page, "Open sidebar").click();
  await button(page, "Notifications").click();
  await button(page, "Send test notification").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Queued");
  state = "attempted";
  await expect(dialog).toContainText("Attempt in progress");
  state = "accepted";
  await expect(dialog).toContainText("Provider accepted");
  await expect(dialog).toContainText("Apple · HTTP 201");
  await expect(dialog).toContainText("Device receipt unverified.");
  await page.evaluate(
    (id) => sessionStorage.setItem("fixture-notification", id),
    id,
  );
  await expect(dialog).toContainText("Notification confirmed on this device.");
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  // Stop background history polling before waiting for in-flight proxy calls.
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});
