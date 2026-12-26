#!/usr/bin/env bun
/* oxlint-disable no-await-in-loop, consistent-function-scoping -- one sample after the other; a page function holds what it uses */
// Temporary, never merged (#3844): from the key to the tab's end, and to the shell's, in the published app on macOS.
//   VERSION=0.1.157 bun zz-close.ts <app executable> [--user-data-dir=...]
import type { Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { openApp } from "./terminal.ts";

const [exe = "", ...args] = process.argv.slice(2);
const ROUNDS = Number(process.env["ROUNDS"] ?? "10");
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const now = (): number => performance.timeOrigin + performance.now();
const say = (...parts: (string | number)[]): void =>
  console.log(["CLOSE", process.env["WHERE"] ?? "", `v${process.env["VERSION"]}`, ...parts].join(" | "));

/** The shells with a terminal of their own. */
const shells = (): number[] =>
  execFileSync("ps", ["-axww", "-o", "pid=,tty=,comm="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line))
    .filter((row) => row !== null && !row[2]?.startsWith("?") && /(^|\/|-)(bash|zsh|sh)$/.test(row[3] ?? ""))
    .map((row) => Number(row?.[1]));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function ended(pid: number, ms: number): Promise<number> {
  const end = now() + ms;
  while (now() < end) {
    if (!alive(pid)) return now();
    await sleep(1);
  }
  return 0;
}
const tabs = (page: Page) => page.getByRole("tablist", { name: "Tabs" }).getByRole("tab");

async function openTab(page: Page): Promise<number> {
  const [count, before] = [await tabs(page).count(), new Set(shells())];
  await page.keyboard.press("Meta+t");
  await tabs(page).nth(count).waitFor({ timeout: 30_000 });
  for (let i = 0; i < 400; i += 1) {
    const fresh = shells().find((pid) => !before.has(pid));
    if (fresh !== undefined) {
      await page.waitForFunction(
        () =>
          /[$%>#]\s*$/.test(
            [...document.querySelectorAll("[data-focused='true'] .term-row")]
              .map((row) => row.textContent ?? "")
              .join("\n")
              .trimEnd(),
          ),
        undefined,
        { timeout: 20_000 },
      );
      return fresh;
    }
    await sleep(25);
  }
  throw new Error(
    `no new shell; with a terminal: ${execFileSync("ps", ["-axww", "-o", "pid=,ppid=,tty=,comm="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => !line.includes("??"))
      .slice(0, 12)
      .join(" ; ")}`,
  );
}
/** Presses `key` and returns ms to the tab's end and the shell's, from the moment the key is sent. */
async function press(page: Page, key: string, pid: number, ms: number) {
  await page.evaluate((limit) => {
    const at = () => performance.timeOrigin + performance.now();
    const count = () => document.querySelectorAll('[role="tablist"][aria-label="Tabs"] [role="tab"]').length;
    const was = count();
    const seen = { key: 0, tab: 0 };
    Reflect.set(window, "closing", seen);
    window.addEventListener(
      "keydown",
      function down(event) {
        if (event.key === "Control" || event.key === "Meta") return;
        seen.key = at();
        window.removeEventListener("keydown", down, true);
      },
      true,
    );
    const look = () => {
      if (seen.tab === 0 && count() < was) {
        seen.tab = at();
        watch.disconnect();
      }
    };
    const watch = new MutationObserver(look);
    watch.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => watch.disconnect(), limit + 2_000);
  }, ms);
  const sent = now();
  const shell = ended(pid, ms);
  await page.keyboard.press(key);
  await page
    .waitForFunction(() => Reflect.get(Reflect.get(window, "closing") as object, "tab") !== 0, undefined, {
      timeout: ms,
    })
    .catch(() => undefined);
  const seen = (await page.evaluate(() => Reflect.get(window, "closing"))) as { key: number; tab: number };
  const shellAt = await shell;
  // From the moment the key is sent: the app can act on it before a listener in the page hears of it (Cmd+W).
  const from = sent;
  return {
    tab: seen.tab === 0 ? null : seen.tab - from,
    shell: shellAt === 0 ? null : shellAt - from,
    heard: seen.key !== 0,
  };
}

const page = await openApp(exe, args);
const pane = page.locator("[data-focused='true'] [data-terminal]").first();
const button = (name: string) => page.getByRole("button", { name, includeHidden: true });
await pane.or(button("Use this computer")).or(button("New terminal").first()).first().waitFor({ timeout: 90_000 });
if (await button("Use this computer").isVisible()) await button("Use this computer").click();
await pane.or(button("New terminal").first()).first().waitFor({ timeout: 240_000 });
if (!(await pane.isVisible())) await button("New terminal").first().click();
await pane.getByRole("textbox").focus({ timeout: 60_000 });
await sleep(3_000);
const show = (values: (number | null)[]): string => {
  const known = values.filter((value) => value !== null).toSorted((a, b) => a - b);
  if (known.length === 0) return "never";
  const middle = known.length / 2;
  const median = Number.isInteger(middle)
    ? ((known[middle - 1] ?? 0) + (known[middle] ?? 0)) / 2
    : (known[Math.floor(middle)] ?? 0);
  return `${median.toFixed(0)} ms (${(known[0] ?? 0).toFixed(0)} to ${(known.at(-1) ?? 0).toFixed(0)}), ${known.length} of ${values.length}`;
};
for (const [name, key, age, limit] of [
  ["Ctrl+D, new shell", "Control+d", 0, 9_000],
  ["Ctrl+D, shell older than 6 s", "Control+d", 6_500, 9_000],
  ["Cmd+W, new shell", "Meta+w", 0, 9_000],
  ["Cmd+D (splits)", "Meta+d", 0, 2_500],
] as const) {
  const [tab, shell]: [(number | null)[], (number | null)[]] = [[], []];
  let heard = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    const pid = await openTab(page);
    await sleep(age === 0 ? 300 : age);
    const got = await press(page, key, pid, limit);
    tab.push(got.tab);
    shell.push(got.shell);
    if (got.heard) heard += 1;
    if (got.tab === null) {
      await page.keyboard.press("Meta+w");
      await sleep(700);
      const close = page
        .getByRole("alertdialog")
        .getByRole("button", { name: /close|end/i })
        .first();
      if (await close.isVisible()) await close.click();
    }
    await sleep(500);
  }
  say(name, "tab gone", show(tab), "shell ended", show(shell), `key seen by the page ${heard} of ${ROUNDS}`);
}
process.exit(0);
