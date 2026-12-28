import { expect, test, type Page } from "@playwright/test";
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const fill = (page: Page, name: string, text: string) =>
  page.getByLabel(name, { exact: true }).fill(text);
async function capture(page: Page, name: string) {
  if (process.env.BACKTALK_CAPTURE && !process.env.E2E_BASE_URL)
    await page.screenshot({ path: ".wrangler/" + name + ".png" });
}
async function workspace(page: Page) {
  await page.goto("/");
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
  await capture(page, "board");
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
    dialog.getByText("Plugins → + → Add custom MCP server"),
  ).toBeVisible();
  await expect(dialog.getByText(/No separate package/)).toBeVisible();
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
