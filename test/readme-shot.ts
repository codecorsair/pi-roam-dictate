// The README's images, taken by the browser tests when DICTATE_SHOT names a folder (docs/releasing.md).
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import type { openPage } from "@earendil-works/pi-roam/v1/testing";

type Browser = Awaited<ReturnType<typeof openPage>>["browser"];

/** The README shows dark mode. Call before opening the page: switching later redraws the editor under test. */
export async function readmeScheme(browser: Browser): Promise<void> {
  if (process.env.DICTATE_SHOT) await browser.colorScheme("dark");
}

/** Saves `name`.png, cropped to what `clip` (a page expression for `{ x, y, width, height }` on screen) measures. */
export async function readmeShot(browser: Browser, name: string, clip: string): Promise<void> {
  const folder = process.env.DICTATE_SHOT;
  if (!folder) return;
  // Let any sliding highlight settle.
  await browser.evaluate("new Promise((done) => setTimeout(done, 500))");
  const { data } = await browser.call("Page.captureScreenshot", { format: "png" }) as { data: string };
  // Cropped in the page: a DevTools `clip` ignores its offset in the phone viewport.
  const cropped = await browser.evaluate<string>(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(data)}), (char) => char.charCodeAt(0));
    const full = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const { x, y, width, height } = ${clip};
    const scale = full.width / innerWidth;
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    canvas.getContext("2d").drawImage(full, x * scale, y * scale, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").split(",")[1];
  })()`);
  await writeFile(join(folder, `${name}.png`), Buffer.from(cropped, "base64"));
}
