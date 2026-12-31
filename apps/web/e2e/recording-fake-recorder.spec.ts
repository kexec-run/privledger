import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  cleanupFakeRecorderArtifacts,
  cleanupRecordingFixture,
  ensureRecorderIdle,
  getRecordings,
  openFirstCard,
  readRecordingMetadata,
  recorderState,
  refreshIndex,
  resetFakeRecorderMode,
  setFakeRecorderMode,
  writeRecordingFixture,
} from "./helpers";

const previousId = "e2e-previous-entry";
const sessionId = /^\d{4}-\d{2}-\d{2}-\d{4,6}$/;

test.beforeEach(async ({ request }) => {
  await ensureRecorderIdle(request);
});

test.afterEach(async ({ request }) => {
  await ensureRecorderIdle(request);
  resetFakeRecorderMode();
  cleanupFakeRecorderArtifacts();
  cleanupRecordingFixture(previousId);
  await refreshIndex(request);
});

test("fake recorder starts from dialog, stops, selects latest, and opens enrichment", async ({ page, request }) => {
  const captureDir = process.env.PRIVLEDGER_E2E_CAPTURE_DIR;
  if (captureDir) {
    await page.setViewportSize({ width: 1680, height: 1440 });
    fs.mkdirSync(captureDir, { recursive: true });
  }
  await page.goto("/");
  await page.getByTestId("record-button").click();
  await expect(page.getByRole("heading", { name: "Prepare recording" })).toBeVisible();
  if (captureDir) {
    await page.screenshot({ path: path.join(captureDir, "recording-guide.png"), fullPage: true });
  }

  await page.getByTestId("start-recording-button").click();
  await expect(page.getByTestId("session-dialog").getByRole("heading", { name: "Recording" })).toBeVisible();
  await expect.poll(() => recorderState(request)).toBe("recording");
  await expect(page.getByTestId("stop-recording-button")).toBeVisible();
  await page.getByTestId("stop-recording-button").click();
  await expect(page.getByTestId("session-enrichment")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("session-enrichment").getByTestId("enrichment-form")).toBeVisible();
  await expect(page.getByTestId("session-enrichment").getByTestId("save-enrichment-button")).toBeVisible();
  await expect(page.getByTestId("enrichment-form")).toHaveCount(1);
  if (captureDir) {
    await page.screenshot({ path: path.join(captureDir, "enrichment-dialog.png"), fullPage: true });
  }

  const [saved] = await getRecordings(request);
  expect(saved.id).toMatch(sessionId);
  expect(readRecordingMetadata(saved.id).metadata_quality).toBe("basic");

  await page.getByRole("button", { name: "Enrich later" }).click();
  await expect(page.getByTestId("session-dialog")).toHaveCount(0);
  await page.getByTestId("enrich-metadata-button").click();
  await expect(page.getByTestId("enrichment-form")).toBeVisible();
  await expect(page.getByTestId("enrichment-form")).toHaveCount(1);

});

test("a recorder that fails to start is reported without opening an earlier entry", async ({ page, request }) => {
  writeRecordingFixture(previousId);
  await refreshIndex(request);
  setFakeRecorderMode("camera-missing");

  await page.goto("/");
  await page.getByTestId("record-button").click();
  await page.getByTestId("start-recording-button").click();

  const dialog = page.getByTestId("session-dialog");
  await expect(dialog.getByRole("heading", { name: "Recording failed" })).toBeVisible();
  await expect(page.getByTestId("session-failed")).toContainText("Video device missing: /dev/fake-camera");
  await expect(page.getByTestId("stop-recording-button")).toHaveCount(0);
  await expect(page.getByTestId("enrichment-form")).toHaveCount(0);

  await dialog.getByRole("button", { name: "Close session dialog" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("enrichment-form")).toHaveCount(0);
});

test("a page opened during a recording can stop it", async ({ page, request }) => {
  await request.post("/api/recordings/start");
  await page.goto("/");

  await expect(page.getByTestId("session-dialog").getByRole("heading", { name: "Recording" })).toBeVisible();
  await page.getByTestId("stop-recording-button").click();
  await expect(page.getByTestId("session-enrichment").getByTestId("enrichment-form")).toBeVisible();
});

test("a recorder that ends by itself opens the entry it saved", async ({ page, request }) => {
  // Dated today, the day the dashboard opens on.
  const now = new Date();
  const previous = writeRecordingFixture(previousId, {
    timestamp_utc: now.toISOString(),
    timestamp_local: `${now.toLocaleDateString("en-CA")}T00:00:00`,
  });
  await refreshIndex(request);
  setFakeRecorderMode("ends-early");

  // Load the earlier entry's values into the form first.
  await page.goto("/");
  await openFirstCard(page);
  await page.getByTestId("enrich-metadata-button").click();
  await expect(page.getByTestId("enrichment-input-mood")).toHaveValue(String(previous.mood));

  // Hold back the new entry's values to see what the form shows meanwhile.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/api\/recordings\/\d[\d-]+\/enrichment$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.getByTestId("record-button").click();
  await page.getByTestId("start-recording-button").click();

  await expect(page.getByTestId("session-notice")).toContainText("ended before you pressed Stop");
  await expect(page.getByTestId("session-enrichment").getByTestId("enrichment-form")).toBeVisible();
  await expect(page.getByTestId("enrichment-input-mood")).toHaveCount(0);
  release();

  await page.getByTestId("enrichment-input-mood").fill("5");
  await page.getByTestId("save-enrichment-button").click();
  await expect(page.getByTestId("session-dialog")).toHaveCount(0);

  const [newest] = await getRecordings(request);
  expect(newest.id).toMatch(sessionId);
  expect(readRecordingMetadata(newest.id).mood).toBe(5);
  expect(readRecordingMetadata(previousId).mood).toBe(previous.mood);
});
