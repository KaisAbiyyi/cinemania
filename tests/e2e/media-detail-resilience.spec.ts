import { expect, test, type Page } from "@playwright/test";

/**
 * Media detail pages must survive partial TMDB payloads.
 *
 * The offline mock (tests/fixtures/mock-tmdb.cjs) answers every /movie/<id>/* sub-resource
 * (credits, release_dates, keywords, reviews, videos, similar, recommendations) with the bare
 * movie detail object, and every /tv/<id>/* sub-resource with empty arrays. Before the guards in
 * src/feature/media/components/detail/* this crashed the client tree with
 * "Cannot read properties of undefined (reading 'find')" and the root error boundary replaced
 * the page, footer and TMDB attribution included.
 */

const ROUTES = [
    { path: "/movie/27205-inception", heading: "Fight Club" },
    { path: "/tv/1399-game-of-thrones", heading: "Game of Thrones" },
];

function collectPageErrors(page: Page): string[] {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    return errors;
}

for (const route of ROUTES) {
    test(`detail page ${route.path} renders without client errors on partial TMDB data`, async ({ page }) => {
        const errors = collectPageErrors(page);

        const response = await page.goto(route.path);
        expect(response?.status()).toBe(200);

        // Settle on either the rendered header or the root error boundary, then fail on errors first
        // so a regression reports the actual exception rather than a missing element.
        const header = page.locator("section[aria-label='Media Detail Header']").first();
        const crashed = page.getByRole("heading", { name: /couldn.t load/i });
        await expect(header.or(crashed).first()).toBeAttached({ timeout: 30000 });
        await page.waitForLoadState("networkidle");

        expect(errors, `uncaught page errors on ${route.path}`).toEqual([]);
        await expect(crashed).toHaveCount(0);
        await expect(header).toBeAttached();

        if (route.heading) {
            await expect(page.getByRole("heading", { name: route.heading }).locator("visible=true").first()).toBeVisible();
        }

        const credits = page.locator("#credits");
        await credits.scrollIntoViewIfNeeded();
        await expect(credits).toBeVisible();
        await expect(credits).toContainText("TMDB");
    });
}
