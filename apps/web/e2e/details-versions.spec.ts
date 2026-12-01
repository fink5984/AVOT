import { expect, test } from "@playwright/test";
import { apiConsignor, login, markPhotoComplete } from "./helpers";

/*
 * "גרסאות הספר" through the real UI: the case of book 10000269. One editor's text is approved, a second editor replaces
 * it and approves again; the first approved version is looked at beside the current details (word by word) BEFORE
 * anything changes, then "החזרה לגרסה זו" swaps it in and the replaced details stay in the list.
 *   E2E_BASE_URL=http://localhost:3210 npx playwright test e2e/details-versions.spec.ts
 */
test("view an approved version beside the current details, then swap it in (the replaced details are kept)", async ({ page }) => {
  await login(page);
  const origin = new URL(page.url()).origin;
  const consignor = await apiConsignor(page);
  const made = await page.request.post("/api/inventory", { data: { title: `תולדות וזכרונות ${Date.now()}`, consignorId: consignor.id, opId: crypto.randomUUID() }, headers: { origin } });
  expect(made.ok()).toBeTruthy();
  const itemId = (await made.json()).item.id as string;
  await markPhotoComplete(page, itemId);
  const patch = async (data: Record<string, unknown>) => expect((await page.request.patch(`/api/inventory/${itemId}`, { data, headers: { origin } })).ok()).toBeTruthy();
  const approve = async () => {
    const v = (await (await page.request.get(`/api/inventory/${itemId}`)).json()).item.detailsVersion as number;
    expect((await page.request.post(`/api/inventory/${itemId}/review`, { data: { action: "approve", detailsVersion: v }, headers: { origin } })).ok()).toBeTruthy();
  };

  const first = "ספר תולדות וזכרונות על רבי הלל מקולומיאה. בסופו מכתב מאת רבי יחיאל דנציגר מאלכסנדר, חתום יחיאל בן מלכה לתשובה.";
  await patch({ catalogHeadline: "תולדות וזכרונות - מהדורה ראשונה", catalogDescription: first, edition: "מהדורה ראשונה" });
  await approve();
  await patch({ catalogHeadline: "חוברת חשובה", catalogDescription: "תולדות וזכרונות - קצר.\n\nכולל העטיפה המקורית", edition: null });
  await approve();

  await page.goto(`/inventory/${itemId}`);
  await page.getByTestId("versions-toggle").click();
  const rows = page.getByTestId("version-row");
  // the whole history: received, edited, approved, edited by the second person, approved again
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(0)).toContainText("האישור הנוכחי");
  await expect(rows.nth(1)).toContainText("עריכה ידנית");
  await expect(rows.nth(1)).toContainText("שונו: מהדורה, כותרת קטלוגית, תיאור קטלוגי");
  await expect(rows.nth(4)).toContainText("קליטת הספר");
  await page.getByRole("tab", { name: /מאושרות בלבד/ }).click();
  await expect(rows).toHaveCount(2);
  const firstApproval = rows.nth(1);
  await expect(firstApproval).toHaveAttribute("data-kind", "APPROVED");

  // look first, FROM the old version TO now: what the old approved text had and is gone now is struck out (red), what was
  // written since is added (green) - the direction never depends on what a restore would do. Nothing changed yet.
  await firstApproval.getByRole("button", { name: "צפייה והשוואה" }).click();
  const view = page.getByTestId("version-view");
  await expect(view).toBeVisible();
  await expect(view.locator("del[data-diff=del]").filter({ hasText: "יחיאל" }).first()).toBeVisible();
  await expect(view.locator("ins[data-diff=ins]").filter({ hasText: "קצר" }).first()).toBeVisible();
  await expect(view.locator("ins[data-diff=ins]").filter({ hasText: "יחיאל" })).toHaveCount(0);
  await expect(page.getByTestId("diff-legend")).toContainText("היה בגרסה הישנה ואינו קיים");
  await expect(page.getByTestId("version-extra-count")).toContainText("שדה אחד השתנה");
  await expect(page.getByTestId("version-extra")).not.toHaveAttribute("open", "");
  await expect(page.getByTestId("version-meta-old")).toContainText("גרסה מאושרת");
  await expect(page.getByTestId("version-meta-current")).toBeVisible();
  await page.screenshot({ path: "test-results/details-versions-compare.png", fullPage: false });
  await view.getByRole("tab", { name: "זו לצד זו" }).click();
  await expect(view.getByTestId("version-catalogDescription-old")).toContainText("יחיאל");
  await expect(view.getByTestId("version-catalogDescription-new")).not.toContainText("יחיאל");
  await view.getByRole("tab", { name: "הגרסה הישנה בשלמותה" }).click();
  await expect(view).toContainText(first);
  await expect(view.locator("del, ins")).toHaveCount(0);
  expect((await (await page.request.get(`/api/inventory/${itemId}`)).json()).item.catalogHeadline).toBe("חוברת חשובה");

  // then swap it in
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("version-restore").click();
  await expect(page.getByText("הגרסה הוחזרה (3 שדות)")).toBeVisible();
  const after = (await (await page.request.get(`/api/inventory/${itemId}`)).json()).item;
  expect(after.catalogDescription).toBe(first);
  expect(after.catalogHeadline).toBe("תולדות וזכרונות - מהדורה ראשונה");
  expect(after.edition).toBe("מהדורה ראשונה");
  expect(after.reviewStatus).toBe("IN_REVIEW");

  // the restore is a step of the history; the replaced details (the second approval) are still there
  await page.getByRole("tab", { name: /כל השינויים/ }).click();
  await expect(rows).toHaveCount(6);
  await expect(rows.nth(0)).toContainText("החזרת הגרסה המאושרת");
  await expect(rows.nth(0)).toContainText("זהה לפרטים הנוכחיים");
  await expect(rows.nth(1)).toHaveAttribute("data-kind", "APPROVED");
  await expect(rows.nth(1)).not.toContainText("זהה לפרטים הנוכחיים");
  await page.getByTestId("versions-list").scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/details-versions-list.png", fullPage: false });
});
