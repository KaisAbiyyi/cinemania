import { expect, test, type Page } from "@playwright/test";

// CINE-028 TMDB compliance: every primary surface (discovery, detail, search and the
// CineMatch room flow) must show the TMDB logo linked to themoviedb.org and the exact
// non-endorsement notice required by the TMDB API terms of use.
const NOTICE = "This product uses the TMDB API but is not endorsed or certified by TMDB.";

async function expectTmdbAttribution(page: Page, label: string) {
  const credits = page.locator("footer #credits");
  await credits.scrollIntoViewIfNeeded();
  await expect(credits, `${label}: credits block visible`).toBeVisible();
  await expect(credits, `${label}: non-endorsement notice`).toContainText(NOTICE);
  const link = credits.getByRole("link", { name: "The Movie Database" });
  await expect(link, `${label}: logo links to TMDB`).toHaveAttribute("href", /^https:\/\/www\.themoviedb\.org\/?$/);
  await expect(link).toHaveAttribute("rel", /noopener/);
  const logo = credits.getByRole("img", { name: "The Movie Database" });
  await expect(logo).toBeVisible();
  await expect
    .poll(() => logo.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth), { message: `${label}: logo decoded` })
    .toBeGreaterThan(0);
}

test.describe("CINE-028 TMDB attribution on primary routes", () => {
  const staticRoutes: Array<{ path: string; label: string }> = [
    { path: "/", label: "discovery home" },
    { path: "/movie", label: "movie discovery" },
    { path: "/tv", label: "tv discovery" },
    { path: "/search?q=Inception", label: "search results" },
    { path: "/cinematch", label: "cinematch landing" },
    { path: "/cinematch/room", label: "cinematch create/join" },
  ];

  for (const route of staticRoutes) {
    test(`${route.label} (${route.path}) shows TMDB logo and notice`, async ({ page }) => {
      const response = await page.goto(route.path);
      expect(response?.status(), `${route.path} must not fail server-side`).toBeLessThan(500);
      await expectTmdbAttribution(page, route.label);
    });
  }

  test("live CineMatch room (/cinematch/room/[roomId]) shows TMDB logo and notice", async ({ page }) => {
    test.setTimeout(60000);
    await page.goto("/cinematch/room");
    await page.getByLabel("Your display name").fill("Attribution host");
    await page.getByRole("button", { name: "Create Screening Room" }).click();
    await expect(page).toHaveURL(/\/cinematch\/room\/[a-f0-9-]{36}$/i, { timeout: 30000 });
    await expect(page.getByTestId("cm-room-code")).toBeVisible({ timeout: 15000 });
    await expectTmdbAttribution(page, "live room lobby");
  });

  test("unknown room id still renders attribution (error state inside the shell)", async ({ page }) => {
    const response = await page.goto("/cinematch/room/00000000-0000-4000-8000-000000000028");
    expect(response?.status()).toBeLessThan(500);
    await expectTmdbAttribution(page, "unknown room");
  });

  // The movie detail route is asserted on its server-rendered HTML only: under the offline TMDB
  // mock (no detail/credits/release_dates fixtures) the client crashes in DetailHeaderInfo and
  // the root global-error boundary replaces the shell. Tracked separately as a pre-existing defect.
  test("attribution is server-rendered (present before client JavaScript)", async ({ request }) => {
    for (const path of ["/", "/movie/27205-inception", "/search?q=Inception", "/cinematch/room", "/cinematch/room/00000000-0000-4000-8000-000000000028"]) {
      const res = await request.get(path);
      expect(res.status()).toBe(200);
      const html = await res.text();
      expect(html, `${path}: SSR notice`).toContain(NOTICE);
      expect(html, `${path}: SSR logo`).toContain("tmdb-attribution.svg");
    }
  });
});
