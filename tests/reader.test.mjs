import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

const directory = await mkdtemp(join(tmpdir(), "novel-reader-test-"));
process.env.PASEO_HOME = directory;
let browser;
let script;
let iosScript;
let server;
const handlers = new Map();
before(async () => {
  const outfile = join(directory, "server.cjs");
  await build({ entryPoints: ["index.server.ts"], platform: "node", bundle: true, outfile });
  const module = await import(pathToFileURL(outfile).href);
  server = module.default.default({ handle(contract, handler) {
    handlers.set(contract.name, async input => contract.output.parse(await handler(contract.input.parse(input))));
  } });
  const options = {
    entryPoints: ["tests/browser.jsx"], platform: "browser", bundle: true, write: false, jsx: "automatic",
    alias: { "react-native": "react-native-web" },
    // Match Metro's global alias used by React Native Web Animated.
    define: { "process.env.NODE_ENV": '"production"', __DEV__: "false", global: "globalThis" },
  };
  script = (await build(options)).outputFiles[0].text;
  // Keep the test renderer in Chromium, but give plugin code the native
  // globals: window exists without DOM events and browser storage is absent.
  iosScript = (await build({ ...options, plugins: [{
    name: "native-environment",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]client[\\/][^\\/]+\.tsx?$/ }, async ({ path }) => {
        if (path.includes("node_modules")) return;
        const source = await readFile(path, "utf8");
        return { loader: "tsx", contents: `
          const window = { expo: self.testExpo }, globalThis = window, indexedDB = undefined, localStorage = undefined;
          ${source.replaceAll('from "react-native"', 'from "mock-native"')}
        ` };
      });
      builder.onResolve({ filter: /^mock-native$/ }, () => ({ path: join(process.cwd(), "tests", "ios.jsx") }));
    },
  }] })).outputFiles[0].text;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
});
after(async () => {
  await browser?.close();
  server?.();
  await rm(directory, { recursive: true, force: true });
});

async function setup(t, title, width = 360, height = 660, length = 80, ios = false, sample = {}) {
  const path = join(directory, title + ".txt");
  const chapters = sample.raw ? [] : Array.from({ length }, (_, index) =>
    `第${index + 1}章 示例\n` + (index === 0 ? sample.text ?? Array.from({ length: 42 }, (_, line) =>
      `行${line + 1} 测试中文阅读。🌿`).join("\n") : sample.chapters?.[index] ?? "短章正文" + (index + 1)));
  await writeFile(path, sample.raw ?? chapters.join("\n") + "\n" + title);
  const { book } = await handlers.get("library.import")({ path });
  await handlers.get("library.preferences")(sample.preferences ?? {});
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: ios || !!sample.touch });
  if (sample.init) await page.addInitScript(sample.init);
  const errors = [];
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.on("pageerror", error => { errors.push(error.message); console.error(error); });
  const state = { offline: false, fail: null, turns: [], calls: [] };
  await page.exposeFunction("callServer", async (name, input) => {
    state.calls.push(name);
    await state.delay?.(name, input);
    if (state.offline || state.fail?.(name, input)) throw new Error("主机断开");
    if (name === "library.position") state.turns.push(input);
    return handlers.get(name)(input);
  });
  await page.route("http://reader.test/**", route => route.fulfill({
    contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><style>body{margin:0}#app{display:flex;flex-direction:column;height:100vh}</style><div id="app"></div>',
  }));
  await page.goto("http://reader.test/");
  if (sample.clock) await page.clock.install();
  const button = name => page.getByRole("button", { name, exact: true });
  const click = name => button(name).click({ timeout: 4000 });
  const open = () => click("阅读 " + title);
  const start = async () => {
    // The iOS adapter skips web bindings. Keep Chromium from taking over
    // native-style horizontal drags and sending touchcancel after one move.
    if (ios) await page.addStyleTag({ content: `
      [data-testid="reading-surface"] { touch-action: pan-y pinch-zoom }
      [data-testid="reading-surface"]:has([role="button"][aria-label="点击正文下一页"]) { touch-action: pinch-zoom }
    ` });
    if (ios) await page.evaluate(() => { window.testPlatform = "ios"; Array.prototype.findLast = undefined; });
    await page.addScriptTag({ content: ios ? iosScript : script });
    await expect(button("导入小说")).toBeVisible();
  };
  await start();
  await expect(button("阅读 " + title)).toBeVisible();
  return { page, state, book, button, click, open, start };
}

function mockNativeScreen() {
  window.power = { acquired: [], released: [] };
  window.testExpo = { modules: { ExpoKeepAwake: {
    async activate(tag) {
      window.power.acquired.push(tag);
      if (window.denyWake) throw new Error("unavailable");
      if (window.delayWake) await new Promise(resolve => { window.finishWake = resolve; });
    },
    async deactivate(tag) { window.power.released.push(tag); },
  } } };
}

async function doubleTap(page) {
  const area = page.getByTestId("reading-surface");
  await area.tap();
  await area.tap();
}

async function longPress(page, entering = false) {
  const finger = await drag(page);
  try {
    await expect(page.getByTestId("reader-fullscreen")).toHaveCount(entering ? 1 : 0, { timeout: 1800 });
  } finally { await finger.release(); }
}

test("holding the text toggles fullscreen in both modes without turning or opening settings", async t => {
  for (const [mode, ios] of [["page", true], ["scroll", true], ["scroll", false]]) {
    const { page, open, state, button } = await setup(t, "长按切换" + mode + ios, 390, 844, 8, ios, {
      touch: true, preferences: { mode },
    });
    await open();
    await expect(page.getByTestId("reading-surface")).toBeVisible();
    await longPress(page, true);
    await expect(page.getByTestId("fullscreen-progress")).toHaveText("0.00%");
    await longPress(page);
    await expect(button("排版")).toBeVisible();
    await expect(page.getByTestId("reading-surface")).toBeVisible();
    assert.equal(state.turns.length, 0);
  }
});

// Page-turn taps must stay outside the center shortcut.
const turnPoint = { position: { x: 60, y: 100 } };

test("center taps open settings without turning and the saved blank lines survive reset", async t => {
  const { page, state, open, click, button, start } = await setup(t, "记忆留空", 390, 844, 8, true, {
    preferences: { mode: "page", fullscreenBottomLines: 3 },
  });
  await open();
  await click("全屏");
  const area = page.getByTestId("reading-surface");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(20);
  const first = (await visibleText(page)).slice(0, 20);
  await area.tap();
  await click("记忆");
  await click("增加全屏底部留空");
  await click("重置");
  await expect(page.getByText("0 行", { exact: true })).toBeVisible();
  await expect(button("恢复 3 行")).toBeEnabled();
  await click("返回阅读");
  await expect(page.getByTestId("reader-fullscreen")).toBeVisible();
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  assert.equal(state.turns.length, 0);
  await expect.poll(async () => (await handlers.get("library.list")({})).preferences.fullscreenBottomLines).toBe(0);
  await page.reload();
  await start();
  await open();
  await area.tap();
  await click("恢复 3 行");
  await expect(page.getByText("3 行", { exact: true })).toBeVisible();
  await click("滚动");
  await click("返回阅读");
  await doubleTap(page);
  await expect(page.getByTestId("reader-fullscreen")).toBeVisible();
  await area.tap();
  await expect(button("返回阅读")).toBeVisible();
  assert.equal(state.turns.length, 0);
});

test("desktop right click toggles a two-page spread and restores the scroll preference", async t => {
  const { page, open, button, state } = await setup(t, "电脑双页", 1280, 665, 6, false, {
    text: Array.from({ length: 42 }, (_, i) => "第" + (i + 1) + "行").join("\n"),
  });
  await open();
  const area = page.getByTestId("reading-surface");
  const left = page.getByTestId("page-left");
  const right = page.getByTestId("page-right");
    const menu = () => area.click({ button: "right", ...turnPoint });
  await expect(button("继续下一页 →")).toBeAttached();
  await menu();
  await expect(right).toBeVisible();
  const a = await left.boundingBox();
  const b = await right.boundingBox();
  assert.equal(a.y, b.y);
  assert.equal(a.width, b.width);
  assert.ok(a.x + a.width < b.x);
  const lines = (from, count) => Array.from({ length: count }, (_, i) => "第" + (from + i) + "行").join("");
  await expect.poll(async () => (await screenText(left)).replace(/^\u3000\u3000/, "")).toBe(lines(1, 15));
  await expect.poll(() => screenText(right)).toBe(lines(16, 15));
  await menu();
  await expect(right).toHaveCount(0);
  await expect(button("继续下一页 →")).toBeAttached();
  assert.equal(state.turns.length, 0);
  await menu();
  await expect.poll(() => screenText(right)).toBe(lines(16, 15));
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await screenText(left))).toBe(lines(31, 12));
  await expect.poll(async () => (await screenText(right))).toBe("短章正文2");
  await area.click(turnPoint);
  await expect.poll(async () => (await screenText(left))).toBe("短章正文3");
  await expect.poll(async () => (await screenText(right))).toBe("短章正文4");
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await screenText(left))).toBe(lines(31, 12));
  await expect.poll(async () => (await screenText(right))).toBe("短章正文2");
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => screenText(left)).toBe(lines(1, 15));
  await expect.poll(() => state.turns.map(t => t.position.page)).toEqual([0, 2, 0, 0]);
  await menu();
  await expect(button("继续下一页 →")).toBeAttached();
});

test("desktop spreads resume after a partial right chapter and finish on the last right page", async t => {
  const rows = Array.from({ length: 38 }, (_, i) => "第" + (i + 1) + "行");
  const { page, open, state } = await setup(t, "跨章双页", 1280, 665, 4, false, {
    text: "开篇正文", chapters: { 1: rows.join("\n") }, preferences: { mode: "page", theme: "dark" },
  });
  await open();
  await page.getByTestId("reading-surface").click({ button: "right" });
  const pageSpreadText = locator => locator.evaluate(root => {
    const node = [...root.querySelectorAll("*")].find(item => getComputedStyle(item).position === "absolute" &&
      item.firstChild?.nodeType === 3 && Number(getComputedStyle(item).opacity) > 0.99 && item.checkVisibility());
    if (!node?.firstChild) return "";
    const box = root.getBoundingClientRect();
    const range = document.createRange();
    let visible = "";
    for (let i = 0; i < node.firstChild.length; i++) {
      range.setStart(node.firstChild, i);
      range.setEnd(node.firstChild, i + 1);
      const rect = range.getBoundingClientRect();
      const center = (rect.top + rect.bottom) / 2;
      if (center > box.bottom) break;
      if (center >= box.top && rect.width > 0) visible += node.firstChild.data[i];
    }
    return visible.replace(/^\u3000\u3000/, "");
  });
  const pair = async () => Promise.all(["page-left", "page-right"]
    .map(id => pageSpreadText(page.getByTestId(id))));
  const first = ["\u3000\u3000开篇正文", "\u3000\u3000" + rows.slice(0, 15).join("")];
  const second = ["\u3000\u3000" + rows.slice(15, 30).join(""), rows.slice(30).join("")];
  const cleanPair = async () => (await pair()).map(text => text.replace(/^\u3000\u3000/, ""));
  await expect.poll(cleanPair).toEqual(["开篇正文", rows.slice(0, 15).join("")]);
  await page.keyboard.press("ArrowRight");
  await expect.poll(cleanPair).toEqual([rows.slice(15, 30).join(""), rows.slice(30).join("")]);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(cleanPair).toEqual(["开篇正文", rows.slice(0, 15).join("")]);
  await page.keyboard.press("ArrowRight");
  await expect.poll(cleanPair).toEqual([rows.slice(15, 30).join(""), rows.slice(30).join("")]);
  await page.keyboard.press("ArrowRight");
  await expect.poll(cleanPair).toEqual(["短章正文3", "短章正文4跨章双页"]);
  await expect(page.getByTestId("fullscreen-progress")).toHaveText("100.00%");
  await page.keyboard.press("ArrowLeft");
  await expect.poll(cleanPair).toEqual([rows.slice(15, 30).join(""), rows.slice(30).join("")]);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(cleanPair).toEqual(["开篇正文", rows.slice(0, 15).join("")]);
  await expect.poll(() => state.turns.map(t => t.position.page)).toEqual([1, 0, 1, 2, 1, 0]);
});

test("right click from a scrolled sidebar keeps the first visible line without a passive save", async t => {
  const { page, open, button, state } = await setup(t, "侧栏双页", 1440, 900, 6);
  await page.locator("#app").evaluate(el => { el.style.width = "380px"; el.style.height = "600px"; });
  await open();
  await expect(button("继续下一页 →")).toBeAttached();
  await page.mouse.move(180, 280);
  await page.mouse.wheel(0, 450);
  await expect.poll(() => state.turns.length).toBe(1);
  const area = page.getByTestId("reading-surface");
  const scrolled = () => area.evaluate(el => [...el.querySelectorAll("*")].find(n => n.scrollTop > 0)?.scrollTop);
  const y = await scrolled();
  const start = state.turns[0].position.charOffset;
  const line = await area.evaluate((el, index) => {
    const node = [...el.querySelectorAll("*")].find(n =>
      n.firstChild?.nodeType === 3 && n.textContent.includes("行1 "));
    return node?.textContent.replace(/^\u3000\u3000/, "").slice(index).split("\n")[0] ?? "";
  }, start);
  await area.click({ button: "right" });
  await expect.poll(async () => (await screenText(page.getByTestId("page-left"))).startsWith(line)).toBe(true);
  await expect(page.getByTestId("page-right")).toBeInViewport();
  await area.click({ button: "right" });
  await expect.poll(async () => Math.abs(await scrolled() - y)).toBeLessThan(42);
  await expect(button("继续下一页 →")).toBeAttached();
  assert.equal(state.turns.length, 1);
});

test("desktop paged reader keeps its character when entering and leaving a spread", async t => {
  const { page, open, click, state } = await setup(t, "双页锚点", 1300, 800, 5, false, {
    text: Array.from({ length: 205 }, (_, i) => "第" + i + "处山色青翠。").join(""),
    preferences: { mode: "page", fullscreenBottomLines: 3 },
  });
  await open();
  await click("下一页");
  await expect.poll(() => state.turns.length).toBe(1);
  const original = await visibleText(page);
  const area = page.getByTestId("reading-surface");
  await area.click({ button: "right" });
  const left = page.getByTestId("page-left");
  const right = page.getByTestId("page-right");
  await expect.poll(async () => (await screenText(left)).slice(0, 30)).toBe(original.slice(0, 30));
  const full = await screenText(left) + await screenText(right);
  assert.ok(full.length > original.length);
  const bounds = await right.boundingBox();
  assert.ok(bounds.y + bounds.height <= 800 - 3 * 42);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => state.turns.length).toBe(2);
  assert.equal(state.turns[1].position.charOffset - state.turns[0].position.charOffset, full.length);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => await screenText(left) + await screenText(right)).toBe(full);
  await area.click({ button: "right" });
  await expect(left).toHaveCount(0);
  await expect.poll(() => visibleText(page)).toBe(original);
  assert.equal(state.turns.length, 3);
});

test("desktop center click opens settings and double click enters fullscreen in scroll mode", async t => {
  const { page, open, click, button } = await setup(t, "中心点击");
  await open();
  const area = page.getByTestId("reading-surface");
  await area.click();
  await click("返回阅读");
  await area.dblclick();
  await expect(page.getByTestId("reader-fullscreen")).toBeVisible();
  await area.click();
  await expect(button("返回阅读")).toBeVisible();
});

test("single tap paints the next screen promptly, before synchronization completes", async t => {
  const { page, state, open, button, click } = await setup(t, "点击延迟", 390, 844, 12, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await click("全屏");
  await expect(page.getByTestId("fullscreen-progress")).toHaveText("0.00%");
  const area = button("点击正文下一页");
  const save = Promise.withResolvers();
  t.after(() => save.resolve());
  state.delay = name => name === "library.position" ? save.promise : undefined;
  await area.evaluate(el => {
    el.addEventListener("touchend", () => {
      const start = performance.now();
      const check = () => {
        const progress = document.querySelector("[data-testid=fullscreen-progress]");
        if (progress?.textContent !== "0.00%") window.turnTime = performance.now() - start;
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    }, { once: true });
  });
  await area.tap(turnPoint);
  await page.waitForFunction(() => window.turnTime > 0);
  const latency = await page.evaluate(() => window.turnTime);
  t.diagnostic(`tap to displayed screen: ${latency.toFixed(1)} ms`);
  assert.equal(state.turns.length, 0);
  save.resolve();
  await expect.poll(() => state.turns.length).toBe(1);
  assert.ok(latency < 190);
});

async function drag(page) {
  const bounds = await page.getByTestId("reading-surface").boundingBox();
  const input = await page.context().newCDPSession(page);
  const send = (type, dx, dy) => input.send("Input.dispatchTouchEvent", {
    type, touchPoints: dx === undefined ? [] : [{
      x: bounds.x + bounds.width / 2 + dx, y: bounds.y + bounds.height / 2 + dy,
    }],
  });
  await send("touchStart", 0, 0);
  return {
    move: (dx, dy = 0) => send("touchMove", dx, dy),
    async release(cancel = false) {
      try { await send(cancel ? "touchCancel" : "touchEnd"); }
      finally { await input.detach(); }
    },
  };
}
async function swipe(page, dx, dy) {
  const finger = await drag(page);
  await finger.move(0.45 * dx, 0.45 * dy);
  await finger.move(dx, dy);
  await finger.release();
}

// Reuse the touch source and never wait for a page or animation between
// swipes. This exercises the overlapping gestures a fast reader produces.
async function burst(page, directions) {
  const bounds = await page.getByTestId("reading-surface").boundingBox();
  const input = await page.context().newCDPSession(page);
  const send = (type, dx) => input.send("Input.dispatchTouchEvent", {
    type, touchPoints: type === "touchEnd" ? [] : [{
      x: bounds.x + bounds.width / 2 + dx, y: bounds.y + bounds.height / 2,
    }],
  });
  try {
    for (const direction of directions) {
      await send("touchStart", 0);
      await send("touchMove", -65 * direction);
      await send("touchMove", -143 * direction);
      await send("touchEnd", 0);
    }
  } finally { await input.detach(); }
}

test("rapid swipes are counted once in both directions across short chapters", async t => {
  const { page, state, open, click, book } = await setup(t, "连续快滑", 390, 844, 20, true, {
    init: () => { window.retainNativeTranslation = true; window.motionProfiles = []; }, preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await click("跳转章节 第6章 示例");
  await click("全屏");
  await expect.poll(() => visibleText(page)).toBe("短章正文6");
  const track = page.getByTestId("page-track");
  const saved = async () => (await handlers.get("library.page")({ id: book.id, page: 0 })).book.position.page;
  for (const [direction, expected] of [[1, 11], [-1, 6]]) {
    await track.evaluate(el => {
      const progress = document.querySelector('[data-testid="fullscreen-progress"]');
      window.traceTurns = [];
      function sample() {
        const { x, width } = el.getBoundingClientRect();
        window.traceTurns.push(parseFloat(progress.textContent) / 5 - x / width);
        window.frameId = requestAnimationFrame(sample);
      }
      sample();
    });
    const start = Date.now();
    await burst(page, Array(5).fill(direction));
    const released = Date.now();
    await page.waitForFunction(percent => document.querySelector('[data-testid="fullscreen-progress"]')?.textContent === percent,
      ((expected - 1) * 5).toFixed(2) + "%", { timeout: 1300 });
    const landed = Date.now();
    const shown = await visibleText(page);
    t.diagnostic(`5 gestures in ${released - start}ms, last release to display: ${landed - released}ms, displayed: ${shown}`);
    assert.equal(shown, "短章正文" + expected);
    await expect.poll(saved).toBe(expected - 1);
    assert.equal((await track.boundingBox()).x, 0);
    await expect(page.locator('[data-testid^="preview-"]')).toHaveCount(0);
    const samples = await page.evaluate(() => { cancelAnimationFrame(window.frameId); return window.traceTurns; });
    const steps = samples.slice(1).map((v, i) => direction * (v - samples[i]));
    t.diagnostic(`peak jump: ${Math.round(Math.max(...steps) * 100)}% of a screen, frames: ${samples.length}`);
    assert.ok(steps.every(step => step > -0.01), "rapid swipes should not show an earlier page again");
  }
  assert.equal(state.turns.at(-1).position.page, 5);
  const durations = await page.evaluate(() => window.motionProfiles.map(profile => profile.duration));
  t.diagnostic(`release durations: ${durations.join(", ")}`);
  assert.ok(Math.min(...durations) < durations[0]);
});

test("rapid swipes within a chapter keep exact character positions under slow progress sync", async t => {
  const text = Array.from({ length: 180 }, (_, i) => `L${String(i).padStart(3, "0")}段落`).join("\n");
  const { page, open, click, state, book } = await setup(t, "连翻长章", 390, 844, 4, false, {
    touch: true, preferences: { mode: "page" }, text,
  });
  const delayed = Promise.withResolvers();
  t.after(() => delayed.resolve());
  state.delay = name => name === "library.position" ? delayed.promise : undefined;
  await open();
  await click("全屏");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(20);
  const capacity = (await visibleText(page)).match(/L\d{3}/g).length;
  const firstLine = async () => (await visibleText(page)).slice(0, 4);
  const expected = n => "L" + String(n * capacity).padStart(3, "0");
  await burst(page, [1, 1, 1, 1, 1, 1]);
  await expect.poll(firstLine, { timeout: 1500 }).toBe(expected(6));
  await burst(page, [-1, -1, 1, -1, -1]);
  await expect.poll(firstLine, { timeout: 1500 }).toBe(expected(3));
  assert.equal(state.turns.length, 0);
  delayed.resolve();
  await expect.poll(async () => {
    const result = await handlers.get("library.page")({ id: book.id, page: 0 });
    return result.book.position.charOffset;
  }).toBe(text.indexOf(expected(3)));
  await page.waitForTimeout(350);
  assert.equal(await firstLine(), expected(3));
  await burst(page, [-1, -1, -1, -1, -1, 1]);
  await expect.poll(firstLine).toBe(expected(1));
});

test("rapid swipes in scrolling mode keep the contact across block replacement", async t => {
  const { page, state, open, click } = await setup(t, "滚动快滑", 390, 844, 16, false, {
    touch: true, preferences: { mode: "scroll" },
  });
  await open();
  await click("目录");
  await click("跳转章节 第5章 示例");
  await click("全屏");
  await expect(page.getByTestId("fullscreen-progress")).toHaveText("25.00%");
  await burst(page, [1, 1, 1, 1, 1]);
  await expect(page.getByTestId("fullscreen-progress")).toHaveText("56.25%", { timeout: 1800 });
  await expect(page.getByTestId("page-track").getByText("短章正文10", { exact: true })).toBeInViewport();
  await burst(page, [-1, -1, -1, -1, -1]);
  await expect(page.getByTestId("fullscreen-progress")).toHaveText("25.00%", { timeout: 1800 });
  await expect(page.getByTestId("page-track").getByText("短章正文5", { exact: true })).toBeInViewport();
  await expect.poll(() => state.turns.at(-1).position.page).toBe(4);
});

test("rapid swipes during chapter fetch are replayed in order when the text arrives", async t => {
  const { page, open, click, state } = await setup(t, "连翻等待", 390, 844, 16, true, { preferences: { mode: "page" } });
  const delayed = Promise.withResolvers();
  t.after(() => delayed.resolve());
  const requested = [];
  state.delay = (name, input) => {
    if (name !== "library.page") return;
    requested.push(input.page);
    if (input.page === 5) return delayed.promise;
  };
  await open();
  await click("目录");
  await click("跳转章节 第5章 示例");
  await click("全屏");
  await expect.poll(() => visibleText(page)).toBe("短章正文5");
  await burst(page, [1, 1, 1, -1, 1]);
  const reversed = await drag(page);
  await reversed.move(-130);
  await reversed.move(-122);
  await reversed.release();
  assert.equal(await visibleText(page), "短章正文5");
  assert.equal(state.turns.at(-1).position.page, 4);
  assert.ok(requested.includes(6), "prefetch must run before the pending chapter finishes");
  delayed.resolve();
  await expect.poll(() => visibleText(page)).toBe("短章正文8");
  await expect.poll(() => state.turns.at(-1).position.page).toBe(7);
  await page.waitForTimeout(300);
  assert.equal(await visibleText(page), "短章正文8");
});

test("rapid swipes can interrupt rollback, reverse direction and ignore a cancelled drag", async t => {
  const { page, open, click, state } = await setup(t, "回弹时连翻", 390, 844, 10, true, {
    preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await click("跳转章节 第4章 示例");
  await click("全屏");
  await expect.poll(() => visibleText(page)).toBe("短章正文4");
  const finger = await drag(page);
  await finger.move(-30);
  await expect(page.getByTestId("preview-next")).toBeInViewport();
  await finger.move(-20);
  await finger.release();
  await burst(page, [1, 1, -1, 1]);
  const cancel = await drag(page);
  await cancel.move(-90);
  await cancel.release(true);
  await expect.poll(() => visibleText(page)).toBe("短章正文6");
  await expect.poll(() => state.turns.at(-1).position.page).toBe(5);
  await expect(page.locator('[data-testid^="preview-"]')).toHaveCount(0);
  await page.waitForTimeout(300);
  assert.equal(await visibleText(page), "短章正文6");
  assert.equal((await page.getByTestId("page-track").boundingBox()).x, 0);
});

test("rapid swipes queued behind a slow download are discarded when leaving fullscreen", async t => {
  const { page, open, click, state, button } = await setup(t, "离开取消快滑", 390, 844, 12, false, {
    touch: true, preferences: { mode: "page" },
  });
  const delayed = Promise.withResolvers();
  t.after(() => delayed.resolve());
  state.delay = (name, input) => name === "library.page" && input.page === 4 ? delayed.promise : undefined;
  await open();
  await click("目录");
  await click("跳转章节 第4章 示例");
  await click("全屏");
  await expect.poll(() => visibleText(page)).toBe("短章正文4");
  await burst(page, [1, 1, 1]);
  await longPress(page);
  await expect(button("全屏")).toBeVisible();
  delayed.resolve();
  await page.waitForTimeout(400);
  assert.equal(await visibleText(page), "短章正文4");
  assert.deepEqual(state.turns.map(item => item.position.page), [3]);
});

test("diagonal swipes preview and turn once, including short and near-45 degree up-left swipes", async t => {
  const { page, open, click, state } = await setup(t, "左上斜滑", 390, 844, 9, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await click("跳转章节 第4章 示例");
  await click("全屏");
  await expect.poll(() => visibleText(page)).toBe("短章正文4");
  const finger = await drag(page);
  await finger.move(-70, -70);
  await expect(page.getByTestId("preview-next")).toBeInViewport();
  await expect.poll(async () => (await page.getByTestId("page-track").boundingBox()).x).toBe(-70);
  await finger.release();
  await expect.poll(() => visibleText(page)).toBe("短章正文5");
  for (const [dx, dy, chapter] of [[80, 80, 4], [-75, -84, 5], [80, -80, 4], [-80, 80, 5],
    [80, 75, 4], [-6, -6, 5]]) {
    await swipe(page, dx, dy);
    await expect.poll(() => visibleText(page)).toBe("短章正文" + chapter);
  }
  await expect.poll(() => state.turns.map(t => t.position.page)).toEqual([3, 4, 3, 4, 3, 4, 3, 4]);
});

test("curved up-left and up-right swipes preview and turn even when one component eases back", async t => {
  const { page, open, click, state } = await setup(t, "弧线左上", 390, 844, 9, true, {
    preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await click("跳转章节 第4章 示例");
  await click("全屏");
  await expect.poll(() => visibleText(page)).toBe("短章正文4");
  const paths = [
    [[-3, -26], [-62, -90], [-104, -81]],
    [[-42, -14], [-83, -70], [-74, -112]],
    [[-22, -55], [-38, -98], [-60, -148]],
  ];
  let chapter = 4;
  for (const direction of [1, -1]) {
    const preview = page.getByTestId(direction === 1 ? "preview-next" : "preview-previous");
    for (const path of paths) {
      const finger = await drag(page);
      for (const [x, y] of path) await finger.move(direction * x, y);
      await expect(preview).toBeInViewport({ timeout: 1500 });
      await expect.poll(async () => (await page.getByTestId("page-track").boundingBox()).x).toBe(direction * path.at(-1)[0]);
      await finger.release();
      chapter += direction;
      await expect.poll(() => visibleText(page)).toBe("短章正文" + chapter);
    }
  }
  await swipe(page, 3, -100);
  await expect.poll(() => visibleText(page)).toBe("短章正文5");
  await expect.poll(() => state.turns.map(t => t.position.page)).toEqual([3, 4, 5, 6, 5, 4, 3, 4]);
});

test("a horizontal drag stays continuous when the finger passes through diagonal angles", async t => {
  const { page, open, click, state } = await setup(t, "斜向滑动", 390, 844, 6, true, {
    preferences: { mode: "page", theme: "dark" },
  });
  await open();
  await click("全屏");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(30);
  const finger = await drag(page);
  const track = page.getByTestId("page-track");
  const x = async () => Math.round((await track.boundingBox()).x);
  await finger.move(-76, -6);
  await expect.poll(x).toBe(-76);
  for (const [dx, dy] of [[-95, -90], [-117, -94], [-128, -129], [-145, -120]]) {
    await finger.move(dx, dy);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await x(), dx);
  }
  const adjacent = page.getByTestId("preview-next");
  assert.equal(await adjacent.evaluate(el => [...el.querySelectorAll("*")].some(node => {
    const rect = node.getBoundingClientRect();
    return rect.width === 1 && rect.height > el.clientHeight / 2;
  })), false);
  await finger.release();
  await expect.poll(() => state.turns.length).toBe(1);
  await expect.poll(x).toBe(0);
});

test("a swipe cannot also trigger a tap, even with a synthetic click after release", async t => {
  const { page, open, click, button, state } = await setup(t, "手势互斥", 390, 844, 6, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await click("全屏");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(20);
  const body = button("点击正文下一页");
  const finger = await drag(page);
  await finger.move(-118);
  await expect(page.getByTestId("preview-next")).toBeInViewport();
  await body.dispatchEvent("click");
  await finger.release();
  await body.dispatchEvent("click");
  await expect.poll(() => state.turns.length).toBe(1);
  const shown = await visibleText(page);
  await page.waitForTimeout(550);
  await body.evaluate(el => el.dispatchEvent(new PointerEvent("click", { bubbles: true, pointerType: "touch" })));
  await page.waitForTimeout(300);
  assert.equal(await visibleText(page), shown);
  assert.equal(state.turns.length, 1);
  await body.tap(turnPoint);
  await expect.poll(() => state.turns.length).toBe(2);
});

test("native fullscreen recenters the live text after removing the preview even if native transforms persist", async t => {
  const { page, open, click, state } = await setup(t, "留屏", 390, 844, 9, true, {
    preferences: { mode: "page", theme: "eye" },
    init: () => { window.retainNativeTranslation = true; },
  });
  await open();
  await click("全屏");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(20);
  const track = page.getByTestId("page-track");
  for (const [i, direction] of [1, 1, -1, -1].entries()) {
    const finger = await drag(page);
    await finger.move(-direction * 145);
    const preview = page.getByTestId(direction > 0 ? "preview-next" : "preview-previous");
    await expect(preview).toBeInViewport();
    const expected = await screenText(preview);
    assert.ok(expected.length > 0);
    await finger.release();
    await expect.poll(() => state.turns.length).toBe(i + 1);
    await expect(preview).toHaveCount(0);
    await expect(page.getByTestId("fullscreen-progress")).toBeInViewport();
    const bounds = await track.boundingBox();
    assert.equal(bounds.x, 0, "the progress indicator is visible but the text is offscreen");
    assert.equal(await visibleText(page), expected);
  }
});

test("release eases the page into place and slows rollback without changing finger tracking", async t => {
  const { page, open, click, state } = await setup(t, "松手动画", 390, 844, 5, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await click("全屏");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(20);
  const track = page.getByTestId("page-track");
  for (const distance of [32, 130]) {
    const finger = await drag(page);
    if (distance === 32) await finger.move(-44);
    await finger.move(-distance);
    await expect.poll(async () => (await track.boundingBox()).x).toBe(-distance);
    await track.evaluate(el => {
      window.releaseTime = null;
      window.releaseFrames = [];
      window.addEventListener("touchend", () => {
        const start = performance.now();
        const sample = () => {
          const x = el.getBoundingClientRect().x;
          const next = document.querySelector('[data-testid="preview-next"]')?.getBoundingClientRect();
          if (next) window.releaseFrames.push({ time: performance.now() - start, x, other: next.left - next.width });
          if (Math.abs(x) < 0.01) window.releaseTime = performance.now() - start;
          else requestAnimationFrame(sample);
        };
        sample();
      }, { once: true });
    });
    await finger.release();
    await page.waitForFunction(() => window.releaseTime !== null, undefined, { timeout: 2500 });
    const elapsed = await page.evaluate(() => window.releaseTime);
    t.diagnostic(`${distance}px release to center: ${Math.round(elapsed)} ms`);
    const frames = await page.evaluate(() => window.releaseFrames);
    const points = frames.filter(frame => distance === 32 || frame.x < 0);
    const speeds = points.slice(1).map((frame, i) =>
      Math.abs(frame.x - points[i].x) / Math.max(1, frame.time - points[i].time));
    const drift = Math.max(...points.map(frame => Math.abs(frame.x - frame.other)));
    const peak = Math.max(...speeds);
    t.diagnostic(`peak speed ${peak.toFixed(2)} px/ms, drift ${drift.toFixed(2)} px, positions ${points.map(f => Math.round(f.x))}`);
    assert.ok(drift < 0.5, "both text layers should follow the same animation");
    assert.ok(points.length >= 4);
    for (const [i, frame] of points.slice(1).entries()) {
      const step = frame.x - points[i].x;
      assert.ok(distance === 32 ? step >= -0.1 : step <= 0.1, "release must not reverse direction");
    }
    assert.ok(elapsed >= (distance === 32 ? 90 : 170));
    await expect(page.getByTestId("preview-next")).toHaveCount(0);
    assert.equal(state.turns.length, distance === 32 ? 0 : 1);
  }
});

test("one native clock per release, with bounded motion for a flick, pause and rollback", async t => {
  const { page, open, click, state } = await setup(t, "松手速度", 390, 844, 8, true, {
    init: () => { window.motionProfiles = []; },
    preferences: { mode: "page" },
  });
  await open();
  await click("全屏");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(20);
  for (const [i, dx] of [-145, -125, 32, 150].entries()) {
    const finger = await drag(page);
    await finger.move(dx === 32 ? 44 : dx / 2);
    await finger.move(dx);
    await expect.poll(async () => (await page.getByTestId("page-track").boundingBox()).x).toBe(dx);
    if (i === 1) await page.waitForTimeout(115);
    await finger.release();
    await expect.poll(() => page.evaluate(() => window.motionProfiles.length)).toBe(i + 1);
    await expect(page.locator('[data-testid^="preview-"]')).toHaveCount(0);
  }
  const profiles = await page.evaluate(() => window.motionProfiles);
  for (const { native, curves } of profiles) {
    assert.equal(native, true);
    for (const values of curves) {
      const steps = values.slice(1).map((value, i) => value - values[i]);
      assert.equal(values[0], 0);
      assert.ok(Math.abs(1 - values.at(-1)) < 0.00001);
      assert.ok(Math.min(...steps) >= 0, "motion must be monotonic");
      assert.ok(Math.max(...steps) * steps.length <= 1.51, "large step at release");
      assert.ok(steps.at(-1) * steps.length < 0.45, "motion should come to rest smoothly");
    }
  }
  assert.equal(state.turns.length, 3);
});

test("fullscreen release never uncovers a blank or stale page, including chapter transitions", async t => {
  const { page, open, click, state } = await setup(t, "连续翻页", 390, 844, 9, true, {
    preferences: { mode: "page", theme: "mist" },
  });
  await open();
  await click("全屏");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(20);
  const surface = page.getByTestId("reading-surface");
  const track = page.getByTestId("page-track");
  // Inspect the actual text layers at each paint. Checking the parent alone
  // misses frames where a previous chapter's last screen is still measuring.
  await surface.evaluate(root => {
    const report = window.frameReport = { frames: 0, blank: 0, mismatched: 0, covered: 0, gaps: 0 };
    function sample() {
      const viewport = root.getBoundingClientRect();
      const layer = selector => {
        const node = root.querySelector(selector);
        if (!node) return;
        const bounds = node.getBoundingClientRect();
        for (const text of node.querySelectorAll("*")) {
          if (text.childElementCount || !text.textContent || getComputedStyle(text).position !== "absolute"
            || !text.checkVisibility({ opacityProperty: true })) continue;
          const rect = text.getBoundingClientRect();
          const clip = text.parentElement.getBoundingClientRect();
          if (Math.min(rect.bottom, clip.bottom) - Math.max(rect.top, clip.top) < 20) continue;
          const line = Math.round((clip.top - rect.top) / parseFloat(getComputedStyle(text).lineHeight));
          return { x: bounds.left - viewport.left, first: text.textContent.split("\n")[line] };
        }
      };
      const main = layer('[data-testid="page-track"]');
      const preview = layer('[data-testid^="preview-"]');
      report.frames++;
      if (!main && !preview) report.blank++;
      if (main && preview && Math.abs(main.x) < 0.5 && Math.abs(preview.x) < 0.5) {
        report.covered++;
        if (main.first !== preview.first) report.mismatched++;
      }
      for (let x = 1; x < viewport.width; x += 12) {
        if (![main, preview].some(p => p && p.x <= x + 0.5 && p.x + viewport.width >= x - 0.5)) {
          report.gaps++;
          break;
        }
      }
      window.frameId = requestAnimationFrame(sample);
    }
    sample();
  });
  const seen = [await visibleText(page)];
  for (const [index, direction] of [1, 1, 1, 1, -1, -1, -1, -1].entries()) {
    const finger = await drag(page);
    await finger.move(-direction * 80, 2);
    await finger.move(-direction * 150, 13);
    await finger.release();
    await expect.poll(() => state.turns.length).toBe(index + 1);
    await expect.poll(async () => (await track.boundingBox()).x).toBe(0);
    await expect(page.locator('[data-testid^="preview-"]')).toHaveCount(0);
    const text = await visibleText(page);
    if (direction === 1) seen.push(text);
    else {
      seen.pop();
      assert.equal(text, seen.at(-1));
    }
  }
  const report = await page.evaluate(() => { cancelAnimationFrame(window.frameId); return window.frameReport; });
  t.diagnostic(JSON.stringify(report));
  assert.ok(report.frames > 40);
  assert.ok(report.covered >= 8);
  assert.equal(report.blank + report.gaps + report.mismatched, 0);
});

test("fullscreen direction reversal tracks the newly exposed page, including in scroll mode", async t => {
  for (const mode of ["scroll", "page"]) {
    const { page, open, click, button, state } = await setup(t, "转向" + mode, 390, 844, 9, true, {
      preferences: { mode, theme: "dark" },
    });
    await open();
    await click("目录");
    await click("跳转章节 第4章 示例");
    await expect(button("下一页")).toBeEnabled();
    await click("全屏");
    await expect(page.getByText("短章正文4", { exact: true })).toBeVisible();
    await expect(page.getByTestId("fullscreen-progress")).toHaveText("33.33%");
    if (mode === "page") await expect.poll(() => visibleText(page)).toBe("短章正文4");
    const finger = await drag(page);
    const track = page.getByTestId("page-track");
    const ahead = page.getByTestId("preview-next");
    const back = page.getByTestId("preview-previous");
    await finger.move(-135, 2);
    await expect(ahead).toBeInViewport();
    await expect(ahead).toHaveText("短章正文5");
    await finger.move(-5, 7);
    await finger.move(120, 10);
    await expect(back).toBeInViewport();
    await expect(back).toHaveText("短章正文3");
    await expect(ahead).toHaveCount(0);
    await expect.poll(async () => (await track.boundingBox()).x).toBe(120);
    assert.equal(state.turns.length, 1);
    await finger.release();
    await expect.poll(() => state.turns.length).toBe(2);
    await expect(back).toHaveCount(0);
    await expect(page.getByText("短章正文3", { exact: true })).toBeVisible();
    await expect.poll(async () => (await track.boundingBox()).x).toBe(0);
    assert.deepEqual(state.turns.map(turn => turn.position.page), [3, 2]);
  }
});

test("page follows the finger; rollback and cancellation never save, preview matches both directions", async t => {
  const { page, open, click, button, state } = await setup(t, "拖动预览", 390, 844, 6, true, {
    preferences: { mode: "page", theme: "sand" },
  });
  await open();
  await click("全屏");
  await expect(page.getByTestId("fullscreen-progress")).toHaveText("0.00%");
  const track = page.getByTestId("page-track");
  const x = async () => Math.round((await track.boundingBox()).x);
  const ahead = page.getByTestId("preview-next");
  const back = page.getByTestId("preview-previous");
  await expect.poll(async () => (await visibleText(page)).length).toBeGreaterThan(20);
  const first = await visibleText(page);
  const firstDrag = await drag(page);
  await firstDrag.move(-66);
  await expect.poll(x).toBe(-66);
  await firstDrag.move(-164);
  await expect.poll(x).toBe(-164);
  assert.equal(Math.round((await ahead.boundingBox()).x), 226);
  await expect(ahead).toBeInViewport();
  const preview = await screenText(ahead);
  assert.notEqual(preview, first);
  assert.ok(preview.length > 20);
  assert.equal(state.turns.length, 0);
  await firstDrag.move(-21);
  await firstDrag.release();
  await expect.poll(x).toBe(0);
  await expect(ahead).toHaveCount(0);
  assert.equal(await visibleText(page), first);
  assert.equal(state.turns.length, 0);
  const cancelled = await drag(page);
  await cancelled.move(-152);
  await expect.poll(x).toBe(-152);
  await cancelled.release(true);
  await expect.poll(x).toBe(0);
  assert.equal(state.turns.length, 0);
  await swipe(page, -130, 0);
  await expect.poll(() => state.turns.length).toBe(1);
  await expect.poll(x).toBe(0);
  assert.equal(await visibleText(page), preview);
  const reverse = await drag(page);
  await reverse.move(156);
  await expect.poll(x).toBe(156);
  await expect(back).toBeInViewport();
  assert.equal(await screenText(back), first);
  assert.equal(state.turns.length, 1);
  await reverse.release();
  await expect.poll(() => state.turns.length).toBe(2);
  assert.equal(await visibleText(page), first);
  await swipe(page, 140, 0);
  await expect.poll(x).toBe(0);
  assert.equal(state.turns.length, 2);
  await expect(button("点击正文下一页")).toBeVisible();
});

test("cross-chapter swipes show the actual preceding last screen and next chapter while held", async t => {
  const { page, open, click, state } = await setup(t, "跨章预览", 390, 844, 6, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await click("跳转章节 第2章 示例");
  await click("全屏");
  await expect(page.getByTestId("fullscreen-progress")).toHaveText("16.67%");
  const previous = page.getByTestId("preview-previous");
  const next = page.getByTestId("preview-next");
  await expect.poll(() => visibleText(page)).toBe("短章正文2");
  const finger = await drag(page);
  await finger.move(180);
  await expect(previous).toBeInViewport();
  const ending = await screenText(previous);
  assert.ok(ending.endsWith("行42 测试中文阅读。🌿"));
  assert.equal(state.turns.length, 1);
  await finger.release();
  await expect.poll(() => state.turns.length).toBe(2);
  assert.equal(await visibleText(page), ending);
  const forward = await drag(page);
  await forward.move(-170);
  await expect(next).toBeInViewport();
  assert.equal(await screenText(next), "短章正文2");
  await forward.release();
  await expect.poll(() => state.turns.length).toBe(3);
  assert.equal(await visibleText(page), "短章正文2");
});

test("a second tap after the quick preview restores the original position with no writes", async t => {
  const { page, open, button, state } = await setup(t, "快速双击", 390, 844, 6, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await expect(button("下一页")).toBeEnabled();
  const first = await visibleText(page);
  const area = page.getByTestId("reading-surface");
  await area.tap(turnPoint);
  await page.waitForTimeout(105);
  assert.notEqual(await visibleText(page), first);
  await area.tap(turnPoint);
  await expect(page.getByTestId("reader-fullscreen")).toBeVisible();
  await page.waitForTimeout(300);
  assert.ok((await visibleText(page)).startsWith(first.slice(0, 25)));
  assert.equal(state.turns.length, 0);
}
);

test("mobile fullscreen covers its parent, hides menus and supports double taps and swipes", async t => {
  const { page, state, open, button, click } = await setup(t, "全屏阅读", 390, 844, 80, true, {
    init: mockNativeScreen, preferences: { mode: "page", theme: "eye" },
  });
  await page.locator("#app").evaluate(el => { el.style.height = "565px"; el.style.width = "320px"; });
  await open();
  await click("下一页");
  await expect.poll(() => state.turns.length).toBe(1);
  const first = (await visibleText(page)).slice(0, 20);
  const full = page.getByTestId("reader-fullscreen");
  await doubleTap(page);
  await expect(full).toBeVisible();
  await expect.poll(() => full.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  await expect(button("书架")).toHaveCount(0);
  for (const name of ["目录", "排版", "退出全屏", "上一页", "下一页", "全屏"]) await expect(button(name)).toHaveCount(0);
  await expect(page.getByText("第1章 示例", { exact: true })).toHaveCount(0);
  const progress = page.getByTestId("fullscreen-progress");
  await expect(progress).toHaveText(/^\d+\.\d{2}%$/);
  const box = await progress.boundingBox();
  assert.ok(box.x + box.width > 365 && box.y + box.height > 825);
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  assert.equal(state.turns.length, 1);
  assert.equal(await page.evaluate(() => window.power.acquired.length), 1);
  await button("点击正文下一页").tap(turnPoint);
  await expect.poll(() => state.turns.length).toBe(2);
  const next = (await visibleText(page)).slice(0, 20);
  assert.notEqual(next, first);
  await swipe(page, 110, 5);
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  await swipe(page, 2, -120);
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(next);
  await swipe(page, 0, 125);
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  await swipe(page, -120, 0);
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(next);
  await swipe(page, 125, 0);
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  await expect.poll(() => state.turns.length).toBe(7);
  await longPress(page);
  await expect(full).toHaveCount(0);
  await click("排版");
  await click("暗色");
  await click("返回阅读");
  await click("全屏");
  await expect(full).toHaveCSS("background-color", "rgb(23, 25, 30)");
  await page.setViewportSize({ width: 844, height: 390 });
  await expect.poll(() => full.boundingBox()).toEqual({ x: 0, y: 0, width: 844, height: 390 });
  await expect(page.getByTestId("page-right")).toHaveCount(0);
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(progress).toBeInViewport({ ratio: 0.99 });
  await longPress(page);
  await expect(full).toHaveCount(0);
  await expect(button("书架")).toBeVisible();
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  await page.waitForTimeout(320);
  assert.equal(state.turns.length, 7);
});

test("fullscreen restores scroll position, handles back and falls back to viewport when browser refuses", async t => {
  const { page, button, open, click, state } = await setup(t, "全屏滚动", 375, 720, 4, false, { touch: true });
  await page.evaluate(() => {
    Object.defineProperty(document, "fullscreenEnabled", { value: true, configurable: true });
    document.documentElement.requestFullscreen = async () => { throw new Error("unsupported"); };
    document.getElementById("app").style.height = "520px";
  });
  await open();
  await expect(button("继续下一页 →")).toBeAttached();
  await page.mouse.move(165, 275);
  await page.mouse.wheel(0, 440);
  await expect.poll(() => state.turns.length).toBe(1);
  const saved = state.turns[0].position;
  assert.ok(saved.charOffset > 0);
  const topLine = () => page.getByText("行1 测试中文", { exact: false }).evaluate(el => {
    const clip = el.parentElement.parentElement.parentElement.getBoundingClientRect();
    const stride = parseFloat(getComputedStyle(el).lineHeight);
    const line = Math.floor((clip.top - el.getBoundingClientRect().top + 0.5) / stride);
    return el.textContent.split("\n")[line];
  });
  const first = await topLine();
  assert.ok(first);
  await doubleTap(page);
  await expect(page.getByTestId("reader-fullscreen")).toBeVisible();
  await expect.poll(topLine).toBe(first);
  await expect(button("继续下一页 →")).toHaveCount(0);
  await expect(page.getByTestId("fullscreen-progress")).toHaveText(/^\d+\.\d{2}%$/);
  await longPress(page);
  await expect(button("全屏")).toBeVisible();
  await expect.poll(topLine).toBe(first);
  await click("全屏");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button("全屏")).toBeVisible();
  await expect.poll(topLine).toBe(first);
  await click("书架");
  assert.equal(state.turns.length, 1);
});

test("mobile browser fullscreen keeps legacy page starts and follows browser exit without saving", async t => {
  const { page, state, book, open, click, button } = await setup(t, "旧版全屏", 390, 844, 5, false, {
    touch: true, preferences: { mode: "page" },
  });
  await handlers.get("library.position")({ id: book.id, position: { page: 0, offset: 0.35 } });
  await page.evaluate(() => {
    document.getElementById("app").style.height = "500px";
    let active = null;
    Object.defineProperties(document, {
      fullscreenEnabled: { value: true, configurable: true },
      fullscreenElement: { get: () => active, configurable: true },
    });
    document.documentElement.requestFullscreen = async () => {
      active = document.documentElement;
      document.dispatchEvent(new Event("fullscreenchange"));
    };
    document.exitFullscreen = async () => {
      active = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    };
  });
  await open();
  await expect(button("上一页")).toBeEnabled();
  const first = (await visibleText(page)).slice(0, 20);
  await click("全屏");
  await expect(page.getByTestId("fullscreen-progress")).toBeVisible();
  assert.equal(await page.evaluate(() => !!document.fullscreenElement), true);
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  await page.evaluate(() => document.exitFullscreen());
  await expect(button("全屏")).toBeVisible();
  await expect.poll(async () => (await visibleText(page)).slice(0, 20)).toBe(first);
  await click("全屏");
  await longPress(page);
  await expect(button("全屏")).toBeVisible();
  assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
  assert.equal(state.turns.length, 0);
});

test("a slow neighbour appears under a held finger without exposing a blank page or advancing", async t => {
  const { page, state, open, button, click } = await setup(t, "慢速预览", 390, 844, 6, false, {
    touch: true, preferences: { mode: "page" },
  });
  const pending = Promise.withResolvers();
  t.after(() => pending.resolve());
  state.delay = (name, input) => name === "library.page" && input.page === 2 ? pending.promise : undefined;
  await open();
  await click("目录");
  await click("跳转章节 第2章 示例");
  await expect(button("下一页")).toBeEnabled();
  await click("全屏");
  await expect.poll(() => visibleText(page)).toBe("短章正文2");
  const finger = await drag(page);
  const track = page.getByTestId("page-track");
  const preview = page.getByTestId("preview-next");
  await finger.move(-145);
  assert.equal((await track.boundingBox()).x, 0);
  await expect(preview).toHaveCount(0);
  pending.resolve();
  await expect(preview).toBeInViewport();
  assert.equal(Math.round((await track.boundingBox()).x), -145);
  assert.equal(await screenText(preview), "短章正文3");
  await finger.release(true);
  await expect(preview).toHaveCount(0);
  assert.equal(state.turns.length, 1);
  assert.equal(await visibleText(page), "短章正文2");
});

test("a quick panel close keeps an already displayed tap exactly once", async t => {
  const { page, state, open, button } = await setup(t, "点击后关闭", 390, 844, 6, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await expect(button("下一页")).toBeEnabled();
  const first = await visibleText(page);
  await button("点击正文下一页").tap(turnPoint);
  await page.waitForTimeout(120);
  assert.notEqual(await visibleText(page), first);
  await page.evaluate(() => window.unmount());
  await expect.poll(() => state.turns.length).toBe(1);
  await page.waitForTimeout(310);
  assert.equal(state.turns.length, 1);
  assert.ok(state.turns[0].position.charOffset > 0);
});

test("short fullscreen swipes turn once in all four directions and long press exits without turning", async t => {
  const { page, button, open, click, state } = await setup(t, "滑动翻页", 390, 844, 12, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await click("跳转章节 第5章 示例");
  await expect(button("下一页")).toBeEnabled();
  await doubleTap(page);
  const progress = page.getByTestId("fullscreen-progress");
  await expect(progress).toHaveText("33.33%");
  await page.waitForTimeout(350);
  await swipe(page, -10, 0);
  await expect(progress).toHaveText("41.67%");
  await swipe(page, 0, -12);
  await expect(progress).toHaveText("50.00%");
  await swipe(page, 1, 12);
  await expect(progress).toHaveText("41.67%");
  await swipe(page, 10, 0);
  await expect(progress).toHaveText("33.33%");
  await longPress(page);
  await expect(button("全屏")).toBeVisible();
  await page.waitForTimeout(350);
  assert.deepEqual(state.turns.map(turn => turn.position.page), [4, 5, 6, 5, 4]);
});

test("last swipe intent wins after a short reversal, even well beyond the turn threshold", async t => {
  const { page, open, click, state } = await setup(t, "回拉意图", 390, 844, 9, false, {
    touch: true, preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await click("跳转章节 第4章 示例");
  await click("全屏");
  await expect.poll(() => visibleText(page)).toBe("短章正文4");
  for (const [x, y] of [[1, 0], [-1, 0], [0, 1], [0, -1], [-1, -1], [1, 1], [1, -1]]) {
    const finger = await drag(page);
    for (const distance of [130, 127, 122]) await finger.move(x * distance, y * distance);
    if (x) await expect.poll(async () => (await page.getByTestId("page-track").boundingBox()).x).toBe(x * 122);
    await finger.release();
    await expect(page.locator('[data-testid^="preview-"]')).toHaveCount(0);
    assert.equal(await visibleText(page), "短章正文4");
  }
  const finger = await drag(page);
  for (const dx of [-140, -129, -138, -136]) await finger.move(dx);
  await page.waitForTimeout(550);
  await finger.release();
  await expect.poll(() => visibleText(page)).toBe("短章正文5");
  await expect.poll(() => state.turns.map(t => t.position.page)).toEqual([3, 4]);
  await longPress(page);
  assert.equal(await visibleText(page), "短章正文5");
});

test("fullscreen scrolling keeps vertical scrolling and changes blocks on horizontal swipes", async t => {
  const { page, open, click, state } = await setup(t, "全屏滚动手势", 390, 844, 5, false, { touch: true });
  await open();
  await click("全屏");
  const progress = page.getByTestId("fullscreen-progress");
  await expect(progress).toHaveText("0.00%");
  await swipe(page, 0, -145);
  await expect.poll(() => state.turns.length).toBe(1);
  assert.equal(state.turns[0].position.page, 0);
  assert.ok(state.turns[0].position.offset > 0);
  await expect(progress).not.toHaveText("0.00%");
  await swipe(page, -125, 0);
  await expect(page.getByText("短章正文2", { exact: true })).toBeVisible();
  await expect(progress).toHaveText("20.00%");
  await swipe(page, 125, 0);
  await expect(page.getByText("行1 测试中文", { exact: false })).toBeVisible();
  await longPress(page);
  await expect(page.getByTestId("reader-fullscreen")).toHaveCount(0);
});

test("desktop double click preserves position, and both extra reading palettes persist in fullscreen", async t => {
  const { page, button, open, click, state } = await setup(t, "护眼全屏", 760, 800, 6, false, {
    preferences: { mode: "page" },
  });
  await open();
  for (const [label, color] of [["暖米黄", "rgb(243, 231, 203)"], ["浅青灰", "rgb(220, 233, 236)"]]) {
    await click("排版");
    await click(label);
    await click("返回阅读");
    await click("书架");
    await open();
    const area = button("点击正文下一页");
    await expect(button("下一页")).toBeEnabled();
    if (label === "暖米黄") await area.click({ delay: 600 });
    else await area.dblclick();
    await expect(page.getByTestId("reader-fullscreen")).toHaveCSS("background-color", color);
    await expect(page.getByTestId("fullscreen-progress")).toHaveText("0.00%");
    await area.click({ delay: 600 });
    await expect(button("排版")).toBeVisible();
  }
  await page.waitForTimeout(340);
  assert.equal(state.turns.length, 0);
});

test("mobile reading extends the 10-minute idle limit on turns and touch, suspends in the background", async t => {
  const { page, open, click, button, state } = await setup(t, "阅读保亮", 390, 844, 5, true, {
    init: mockNativeScreen, clock: true, preferences: { mode: "page" },
  });
  const power = () => page.evaluate(() => window.power);
  assert.equal((await power()).acquired.length, 0);
  await open();
  await expect(button("下一页")).toBeEnabled();
  await expect.poll(async () => (await power()).acquired.length).toBe(1);
  await page.clock.fastForward(590_000);
  await click("下一页");
  await page.clock.fastForward(590_000);
  assert.equal((await power()).released.length, 0);
  await page.getByText("阅读保亮", { exact: true }).tap();
  await page.clock.fastForward(590_000);
  assert.equal((await power()).released.length, 0);
  await page.clock.fastForward(11_000);
  const first = await power();
  assert.equal(first.acquired.length, 1);
  assert.deepEqual(first.released, first.acquired);
  assert.equal(state.turns.length, 1);
  await click("上一页");
  await expect.poll(async () => (await power()).acquired.length).toBe(2);
  await page.evaluate(() => window.changeAppState("background"));
  assert.deepEqual((await power()).released, (await power()).acquired);
  await page.evaluate(() => window.resumeReader());
  assert.equal((await power()).acquired.length, 3);
  await click("书架");
  await expect(button("导入小说")).toBeVisible();
  const events = await power();
  assert.equal(new Set(events.acquired).size, 3);
  assert.deepEqual(events.released, events.acquired);
});

test("mobile scrolling renews the wake lock and the system setting persists", async t => {
  const { page, open, click, button, state } = await setup(t, "滚动保亮", 390, 844, 5, true, {
    init: mockNativeScreen, clock: true,
  });
  await open();
  await expect(button("继续下一页 →")).toBeAttached();
  await page.clock.fastForward(580_000);
  await page.mouse.move(180, 310);
  await page.mouse.wheel(0, 340);
  await expect.poll(() => state.turns.length).toBe(1);
  await page.clock.fastForward(30_000);
  assert.equal(await page.evaluate(() => window.power.released.length), 0);
  await click("排版");
  await expect(page.getByText("阅读保亮", { exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => window.power.released.length), 1);
  await page.getByText("阅读保亮", { exact: true }).locator("..").getByRole("button", { name: "跟随系统" }).click();
  await click("返回阅读");
  await click("书架");
  await open();
  await expect(button("继续下一页 →")).toBeAttached();
  assert.equal(await page.evaluate(() => window.power.acquired.length), 1);
  await click("排版");
  await click("10 分钟");
  await click("返回阅读");
  await expect.poll(() => page.evaluate(() => window.power.acquired.length)).toBe(2);
});

test("a denied or delayed native lock cannot crash the reader or outlive its page", async t => {
  const { page, open, click, button } = await setup(t, "系统保亮", 390, 844, 5, true, { init: mockNativeScreen });
  await page.evaluate(() => { window.denyWake = true; });
  await open();
  await expect(button("继续下一页 →")).toBeAttached();
  await click("排版");
  await expect(page.getByText(/系统未允许保亮/)).toBeVisible();
  await page.evaluate(() => { window.denyWake = false; window.delayWake = true; });
  await click("返回阅读");
  await expect.poll(() => page.evaluate(() => !!window.finishWake)).toBe(true);
  await click("书架");
  await expect(button("导入小说")).toBeVisible();
  await page.evaluate(() => window.finishWake());
  await expect.poll(() => page.evaluate(() => window.power.released)).toEqual([await page.evaluate(() => window.power.acquired.at(-1))]);
});

test("mobile browser releases on hide and does not request a desktop lock", async t => {
  function browserWake() {
    window.power = { acquired: [], released: [] };
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: {
      async request(type) {
        window.power.acquired.push(type);
        return { async release() { window.power.released.push(type); } };
      },
    } });
  }
  const phone = await setup(t, "手机浏览器", 390, 844, 5, false, { touch: true, init: browserWake });
  await phone.open();
  await expect.poll(() => phone.page.evaluate(() => window.power.acquired)).toEqual(["screen"]);
  await phone.page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => phone.page.evaluate(() => window.power.released)).toEqual(["screen"]);
  await phone.page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => phone.page.evaluate(() => window.power.acquired.length)).toBe(2);
  const desktop = await setup(t, "电脑浏览器", 840, 720, 5, false, { init: browserWake });
  await desktop.open();
  await expect(desktop.button("继续下一页 →")).toBeAttached();
  await expect(desktop.button("全屏")).toHaveCount(0);
  await desktop.click("排版");
  await expect(desktop.page.getByText("阅读保亮", { exact: true })).toHaveCount(0);
  assert.deepEqual(await desktop.page.evaluate(() => window.power.acquired), []);
});

// Inspect actual visible text, independently of the positions sent over RPC.
async function visibleText(page) {
  return screenText(page.getByRole("button", { name: /点击正文下一页|全书完/ }));
}
async function screenText(locator) {
  return locator.evaluate(root => {
    const body = [...root.querySelectorAll("*")].find(node =>
      getComputedStyle(node).position === "absolute" && node.firstChild?.nodeType === 3 &&
      node.checkVisibility({ opacityProperty: true }));
    if (!body) return "";
    const clip = body.parentElement.getBoundingClientRect();
    const viewport = root.closest('[data-testid="reading-surface"]').getBoundingClientRect();
    if (clip.right <= viewport.left || clip.left >= viewport.right) return "";
    const node = body.firstChild;
    const range = document.createRange();
    let visible = "";
    for (let i = 0; i < node.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const rect = range.getBoundingClientRect();
      const center = (rect.top + rect.bottom) / 2;
      if (center > clip.bottom) break;
      if (center >= clip.top && rect.width > 0) visible += node.data[i];
    }
    // Chapter indentation is a rendering prefix; visual tests compare the
    // chapter text underneath. The dedicated indent test checks it live.
    return visible.replace(/^\u3000\u3000/, "");
  });
}
test("two devices with different widths and type sizes resume at the same first character", async t => {
  const text = Array.from({ length: 150 }, (_, i) => `山路${String(i).padStart(3, "0")}处有一棵🌿树。`).join("");
  const narrow = await setup(t, "跨端", 340, 610, 3, false, { text, preferences: { mode: "page" } });
  await narrow.open();
  await narrow.click("下一页");
  await expect.poll(() => narrow.state.turns.length).toBe(1);
  const expected = await visibleText(narrow.page);
  assert.ok(expected.length > 20);
  const wide = await setup(t, "跨端", 745, 815, 3, false, { text, preferences: { mode: "page", fontSize: 26 } });
  await wide.open();
  await expect(wide.button("下一页")).toBeEnabled();
  const resumed = await visibleText(wide.page);
  assert.equal(resumed.slice(0, 25), expected.slice(0, 25));
  assert.equal(wide.state.turns.length, 0);
  assert.equal(narrow.state.turns[0].position.charOffset, text.indexOf(expected));
  await wide.click("上一页");
  const prefix = await visibleText(wide.page);
  assert.ok(text.includes(prefix + resumed));
  await wide.click("下一页");
  assert.equal(await visibleText(wide.page), resumed);
  await wide.click("下一页");
  const following = await visibleText(wide.page);
  assert.ok(text.includes(resumed + following));
  await expect.poll(async () => {
    const { book } = await handlers.get("library.page")({ id: wide.book.id, page: 0 });
    return book.position.charOffset;
  }).toBe(text.indexOf(following));
  // The narrow client still has the older open session. Resolve its next
  // turn in favour of the host and check the actual start of the screen.
  await narrow.click("下一页");
  await narrow.page.getByRole("button", { name: /使用主机/ }).click();
  await expect.poll(async () => (await visibleText(narrow.page)).slice(0, 25)).toBe(following.slice(0, 25));
  await narrow.page.setViewportSize({ width: 520, height: 715 });
  await expect.poll(async () => (await visibleText(narrow.page)).slice(0, 25)).toBe(following.slice(0, 25));
  await narrow.click("排版");
  await narrow.click("缩小字号");
  await narrow.click("返回阅读");
  await expect.poll(async () => (await visibleText(narrow.page)).slice(0, 25)).toBe(following.slice(0, 25));
  assert.equal(narrow.state.turns.length, 2);
});

test("a cached screen survives offline remount, upload and reflow on a second device", async t => {
  const text = Array.from({ length: 100 }, (_, i) => `故事${i}，小船穿过夜色。`).join("");
  const laptop = await setup(t, "断网续读", 588, 745, 3, false, { text, preferences: { mode: "page" } });
  await laptop.button("阅读 断网续读").locator("..").getByRole("button", { name: "离线缓存 TXT" }).click();
  await expect(laptop.button("移除本机缓存")).toBeVisible();
  await laptop.open();
  laptop.state.offline = true;
  await laptop.click("下一页");
  const expected = (await visibleText(laptop.page)).slice(0, 25);
  assert.equal(expected.length, 25);
  await laptop.page.reload();
  await laptop.page.setViewportSize({ width: 427, height: 712 });
  await laptop.start();
  await laptop.open();
  await expect.poll(async () => (await visibleText(laptop.page)).slice(0, 25)).toBe(expected);
  laptop.state.offline = false;
  await laptop.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(async () => {
    const { book } = await handlers.get("library.page")({ id: laptop.book.id, page: 0 });
    return book.position.charOffset;
  }).toBe(text.indexOf(expected));
  const phone = await setup(t, "断网续读", 375, 812, 3, true, { text, preferences: { mode: "page", fontSize: 20 } });
  await phone.open();
  await expect.poll(async () => (await visibleText(phone.page)).slice(0, 25)).toBe(expected);
  assert.equal(phone.state.turns.length, 0);
});

test("backwards across a block boundary saves the first character of its final screen", async t => {
  const text = Array.from({ length: 90 }, (_, i) => `沿岸${i}，船只交错。`).join("");
  const a = await setup(t, "末屏", 355, 625, 3, false, { text, preferences: { mode: "page" } });
  await a.open();
  await a.click("目录");
  await a.click("跳转章节 第2章 示例");
  await a.click("上一页");
  await expect.poll(() => a.state.turns.length).toBe(2);
  const last = await visibleText(a.page);
  assert.ok(last.length > 0 && text.endsWith(last));
  assert.equal(a.state.turns[1].position.charOffset, text.length - last.length);
  const b = await setup(t, "末屏", 690, 750, 3, false, { text, preferences: { mode: "page", fontSize: 18 } });
  await b.open();
  await expect.poll(() => visibleText(b.page)).toBe(last);
  await b.click("下一页");
  await b.click("上一页");
  await expect.poll(() => visibleText(b.page)).toBe(last);
});

test("a shelf already open on the other device picks up a newly synced position", async t => {
  const text = Array.from({ length: 130 }, (_, i) => `长街${i}，清风送来桂花香。`).join("");
  const sample = { text, preferences: { mode: "page" } };
  const a = await setup(t, "常驻书架", 360, 675, 3, false, sample);
  const b = await setup(t, "常驻书架", 615, 825, 3, false, sample);
  await b.button("阅读 常驻书架").locator("..").getByRole("button", { name: "离线缓存 TXT" }).click();
  await expect(b.button("移除本机缓存")).toBeVisible();
  await a.open();
  await a.click("下一页");
  const first = (await visibleText(a.page)).slice(0, 25);
  await expect.poll(async () => {
    const { book } = await handlers.get("library.page")({ id: a.book.id, page: 0 });
    return book.position.charOffset;
  }).toBe(text.indexOf(first));
  await b.open();
  await expect(b.button("下一页")).toBeEnabled();
  assert.equal((await visibleText(b.page)).slice(0, 25), first);
  assert.equal(b.state.turns.length, 0);
  b.state.offline = true;
  await b.page.reload();
  await b.start();
  await b.open();
  await expect.poll(async () => (await visibleText(b.page)).slice(0, 25)).toBe(first);
});

test("native line strings and web wraps agree across empty lines, emoji and older progress", async t => {
  const text = Array.from({ length: 49 }, (_, i) => `Day ${i}。🌿窗外下着雨，小船沿河向前走。`).join("\n\n");
  const native = await setup(t, "换行位置", 370, 719, 3, true, { text, preferences: { mode: "page" } });
  // A pre-upgrade record has only an approximate offset. Opening it must
  // not silently write back a new position.
  await handlers.get("library.position")({ id: native.book.id, position: { page: 0, offset: 0.33 } });
  await native.open();
  await expect(native.button("上一页")).toBeEnabled();
  assert.equal(native.state.turns.length, 0);
  await native.click("下一页");
  await expect.poll(() => native.state.turns.length).toBe(1);
  const first = (await visibleText(native.page)).slice(0, 25);
  const saved = native.state.turns[0].position;
  assert.equal(text.slice(saved.charOffset).replaceAll("\n", "").slice(0, 25), first);
  const web = await setup(t, "换行位置", 716, 850, 3, false, { text, preferences: { mode: "page" } });
  await web.open();
  await expect.poll(async () => (await visibleText(web.page)).slice(0, 25)).toBe(first);
  await web.click("下一页");
  await expect.poll(() => web.state.turns.length).toBe(1);
  const after = await visibleText(web.page);
  assert.equal(text.slice(web.state.turns[0].position.charOffset).replaceAll("\n", "").slice(0, 25), after.slice(0, 25));
});

test("a scroll position resumes at the first source line on a wider paged device", async t => {
  const text = Array.from({ length: 100 }, (_, i) => `晨雾${i}散去，行舟入港。`).join("");
  const a = await setup(t, "滚动换机", 335, 620, 3, false, { text });
  await a.open();
  await expect(a.button("继续下一页 →")).toBeAttached();
  await a.page.mouse.move(160, 275);
  await a.page.mouse.wheel(0, 542);
  await expect.poll(() => a.state.turns.length).toBe(1);
  const anchor = a.state.turns[0].position.charOffset;
  assert.ok(anchor > 0);
  const b = await setup(t, "滚动换机", 659, 804, 3, false, { text, preferences: { mode: "page", fontSize: 18 } });
  await b.open();
  await expect.poll(async () => (await visibleText(b.page)).slice(0, 25)).toBe(text.slice(anchor, anchor + 25));
  assert.equal(b.state.turns.length, 0);
});

test("arrow keys turn one screen at a time and stay scoped to the focused reading area", async t => {
  const { page, state, button, click, open } = await setup(t, "按键翻页");
  await open();
  await expect(button("继续下一页 →")).toBeAttached();
  await page.keyboard.press("ArrowRight");
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  await expect(button("下一页")).toBeEnabled();
  const text = page.getByText("行1 测试中文", { exact: false });
  const top = () => text.evaluate(el => el.getBoundingClientRect().top);
  const first = await top();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Control+ArrowRight");
  assert.equal(state.turns.length, 0);
  await page.keyboard.down("ArrowRight");
  await expect.poll(top).toBeLessThan(first);
  const second = await top();
  await page.keyboard.down("ArrowRight");
  await page.keyboard.up("ArrowRight");
  await page.keyboard.press("ArrowUp");
  await expect.poll(top).toBe(first);
  await page.keyboard.press("ArrowDown");
  await expect.poll(top).toBe(second);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(top).toBe(first);
  await expect.poll(() => state.turns.length).toBe(4);
  await page.evaluate(() => {
    const input = document.createElement("textarea");
    input.style.cssText = "position:fixed;bottom:0;left:0;width:80px;height:24px";
    document.body.append(input);
    input.value = "chat";
    input.focus();
    input.setSelectionRange(0, 0);
  });
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator("textarea").evaluate(el => el.selectionStart), 1);
  assert.equal(await top(), first);
  await page.locator("textarea").evaluate(el => el.remove());
  await click("目录");
  const search = page.getByLabel("搜索章节");
  await search.fill("第20章");
  await page.keyboard.press("ArrowLeft");
  await expect(button("跳转章节 第20章 示例")).toBeVisible();
  assert.equal(state.turns.length, 4);
  await click("跳转章节 第20章 示例");
  await expect(button("下一页")).toBeEnabled();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByText("短章正文21", { exact: true })).toBeVisible();
  await expect.poll(() => state.turns.length).toBe(6);
  await click("排版");
  await click("滚动");
  await click("返回阅读");
  await expect(button("继续下一页 →")).toBeAttached();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByText("短章正文21", { exact: true })).toBeVisible();
  assert.equal(state.turns.length, 6);
});

test("wheel turns follow pointer location, filter inertia and work across chapter boundaries", async t => {
  const { page, state, button, click, open } = await setup(t, "滚轮翻页");
  await open();
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  await expect(button("下一页")).toBeEnabled();
  const body = button("点击正文下一页");
  await body.hover();
  await page.mouse.wheel(0, -120);
  await page.mouse.wheel(120, 1);
  const wheel = (deltaY, options = {}) => body.evaluate((el, args) => {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...args });
    return el.dispatchEvent(event);
  }, { deltaY, ...options });
  assert.equal(await wheel(120, { ctrlKey: true }), true);
  assert.equal(await wheel(120, { shiftKey: true }), true);
  assert.equal(state.turns.length, 0);
  await page.mouse.wheel(0, 120);
  await expect.poll(() => state.turns.length).toBe(1);
  assert.ok(state.turns[0].position.offset > 0);
  await page.mouse.wheel(0, -120);
  await expect.poll(() => state.turns.length).toBe(2);
  assert.deepEqual(state.turns[1].position, { page: 0, offset: 0 });
  await click("目录");
  await click("跳转章节 第25章 示例");
  await expect(button("下一页")).toBeEnabled();
  assert.equal(await wheel(3), false);
  assert.equal(await wheel(5), false);
  await expect(page.getByText("短章正文25", { exact: true })).toBeVisible();
  await wheel(16);
  await expect(page.getByText("短章正文26", { exact: true })).toBeVisible();
  for (const delta of [95, 80, 55, 32, 20, 8, 2]) await wheel(delta);
  await page.waitForTimeout(200);
  await wheel(1, { deltaMode: 1 });
  await expect(page.getByText("短章正文27", { exact: true })).toBeVisible();
  await expect.poll(() => state.turns.length).toBe(5);
  assert.deepEqual(state.turns.slice(2).map(turn => turn.position.page), [24, 25, 26]);
  await button("排版").hover();
  await page.mouse.wheel(0, -120);
  await click("目录");
  await button("跳转章节 第27章 示例").hover();
  await page.mouse.wheel(0, 240);
  await click("目录");
  await expect(page.getByText("短章正文27", { exact: true })).toBeVisible();
  assert.equal(state.turns.length, 5);
});

test("keyboard navigation survives a footer button becoming disabled at either end", async t => {
  const { page, state, button, click, open } = await setup(t, "首尾翻页");
  await open();
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  await click("下一页");
  await click("上一页");
  await expect(button("上一页")).toBeDisabled();
  await page.keyboard.press("ArrowDown");
  await expect(button("上一页")).toBeEnabled();
  await click("目录");
  await click("跳转章节 第79章 示例");
  await click("下一页");
  await expect(button("下一页")).toBeDisabled();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByText("短章正文79", { exact: true })).toBeVisible();
  await expect.poll(() => state.turns.length).toBe(6);
  assert.deepEqual(state.turns.slice(-3).map(turn => turn.position.page), [78, 79, 78]);
});

test("a slow chapter turn keeps the last screen visible until its replacement is ready", async t => {
  const { page, state, button, click, open } = await setup(t, "平稳翻页", 390, 844, 80, true);
  const blocked = Promise.withResolvers();
  t.after(() => blocked.resolve());
  let requests = 0;
  state.delay = (name, input) => {
    if (name === "library.page" && input.page === 1) {
      requests++;
      return blocked.promise;
    }
  };
  await open();
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  await expect(button("下一页")).toBeEnabled();
  const body = button("点击正文下一页");
  // Sample every animation frame and check the clipping window, not just
  // whether an invisible text node is present somewhere in the document.
  await body.evaluate(root => {
    const result = window.framesSeen = { frames: 0, blank: 0, loading: 0, status: 0, replaced: 0 };
    function sample() {
      result.frames++;
      if (!root.isConnected) result.replaced++;
      if (document.body.innerText.includes("正在打开正文")) result.loading++;
      if (document.body.innerText.includes("待同步")) result.status++;
      const visible = [...root.querySelectorAll("*")].some(el => {
        if (el.childElementCount || !/行1 测试中文|短章正文2/.test(el.textContent)) return false;
        const rect = el.getBoundingClientRect();
        const clip = el.parentElement.getBoundingClientRect();
        return el.checkVisibility({ opacityProperty: true }) &&
          Math.min(rect.bottom, clip.bottom) - Math.max(rect.top, clip.top) >= 40;
      });
      if (!visible) result.blank++;
      window.sample = requestAnimationFrame(sample);
    }
    sample();
  });
  const firstText = page.getByText("行1 测试中文", { exact: false });
  const view = () => firstText.evaluate(el => {
    const text = el.getBoundingClientRect();
    const clip = el.parentElement.getBoundingClientRect();
    return { top: text.top, end: text.bottom <= clip.bottom + 0.5 };
  });
  for (let n = 0; n < 10 && !(await view()).end; n++) {
    const before = (await view()).top;
    await body.click(turnPoint);
    await expect.poll(async () => (await view()).top).toBeLessThan(before);
    // Start another single tap only after the previous tap has been confirmed.
    await expect.poll(() => state.turns.length).toBe(n + 1);
  }
  const finalScreen = await view();
  assert.ok(finalScreen.end);
  const saved = state.turns.length;
  const prefetched = requests;
  await click("下一页");
  await click("下一页");
  await click("下一页");
  await page.waitForTimeout(240);
  assert.equal(state.turns.length, saved);
  assert.deepEqual(await view(), finalScreen);
  blocked.resolve();
  await expect(page.getByText("短章正文2", { exact: true })).toBeVisible();
  await expect.poll(() => state.turns.length).toBe(saved + 1);
  await click("上一页");
  await expect.poll(view).toEqual(finalScreen);
  const frames = await page.evaluate(() => {
    cancelAnimationFrame(window.sample);
    return window.framesSeen;
  });
  t.diagnostic(JSON.stringify(frames));
  assert.ok(frames.frames > 5);
  assert.equal(frames.blank + frames.loading + frames.status + frames.replaced, 0);
  assert.equal(prefetched, 1);
  assert.equal(requests, 1);
});

test("a delayed turn cancelled by opening the directory cannot save or replace the active page", async t => {
  const { page, button, click, open, state } = await setup(t, "中断翻页");
  const blocked = Promise.withResolvers();
  t.after(() => blocked.resolve());
  state.delay = (name, input) => name === "library.page" && input.page === 2 ? blocked.promise : undefined;
  await open();
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  await click("目录");
  await click("跳转章节 第2章 示例");
  await expect(button("下一页")).toBeEnabled();
  await expect.poll(() => state.turns.length).toBe(1);
  await click("下一页");
  await expect(page.getByText("正在加载…")).toBeVisible();
  await expect(page.getByText("短章正文2", { exact: true })).toBeVisible();
  await click("目录");
  await expect(button("跳转章节 第2章 示例")).toHaveAttribute("aria-selected", "true");
  blocked.resolve();
  await click("目录");
  await expect(page.getByText("短章正文2", { exact: true })).toBeVisible();
  assert.equal(state.turns.length, 1);
  await click("下一页");
  await expect(page.getByText("短章正文3", { exact: true })).toBeVisible();
  await expect.poll(() => state.turns.length).toBe(2);
  assert.deepEqual(state.turns.map(turn => turn.position.page), [1, 2]);
});

test("iOS-like runtime without DOM events, browser storage or findLast", async t => {
  const { page, state, button, click, open } = await setup(t, "手机", 390, 844, 80, true);
  await button("阅读 手机").locator("..").getByRole("button", { name: "缓存 TXT（仅本次会话）" }).click();
  await expect(button("移除本机缓存")).toBeVisible();
  await open();
  await click("排版");
  await expect(page.getByText(/当前客户端不支持阅读保亮/)).toBeVisible();
  await expect(button("10 分钟")).toHaveCount(0);
  await click("翻页");
  await click("返回阅读");
  state.offline = true;
  await click("目录");
  await click("跳转章节 第33章 示例");
  await expect(page.getByText("短章正文33")).toBeVisible();
  await button("点击正文下一页").click(turnPoint);
  await expect(page.getByText("短章正文34")).toBeVisible();
  await expect(page.getByText("待同步 · 仅本次会话")).toBeVisible();
  state.offline = false;
  await page.evaluate(() => window.resumeReader());
  await expect.poll(() => state.turns.length).toBe(1);
  assert.equal(state.turns[0].position.page, 33);
  await page.dispatchEvent("body", "pagehide", { bubbles: true });
  await expect.poll(() => page.evaluate(() => typeof window.resumeReader)).toBe("undefined");
});

test("scroll default, theme changes, paged viewport, no passive saves, directory and boundaries", async t => {
  const { page, state, button, click, open } = await setup(t, "分页");
  await open();
  await expect(button("继续下一页 →")).toBeAttached();
  await click("排版");
  await click("翻页");
  for (const [name, color] of [["亮色","rgb(255, 254, 250)"],["暗色","rgb(23, 25, 30)"],["暖米黄","rgb(243, 231, 203)"],
    ["浅青灰","rgb(220, 233, 236)"],["护眼","rgb(220, 235, 215)"]]) {
    await click(name);
    assert.equal(await button("排版").evaluate(el => {
      for (let node = el.parentElement; node; node = node.parentElement) {
        const color = getComputedStyle(node).backgroundColor;
        if (color !== "rgba(0, 0, 0, 0)") return color;
      }
    }), color);
  }
  await click("返回阅读");
  const body = button("点击正文下一页");
  await expect(button("下一页")).toBeEnabled();
  await expect(button("上一页")).toBeDisabled();
  assert.equal(state.turns.length, 0);
  assert.equal(await body.evaluate(el => [el, ...el.querySelectorAll("*")].some(node =>
    /scroll|auto/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight)), false);
  const text = page.getByText("行1 测试中文", { exact: false });
  const top = () => text.evaluate(el => el.getBoundingClientRect().top);
  const first = await top();
  await body.click({ position: { x: 4, y: 4 } });
  await expect.poll(() => state.turns.length).toBe(1);
  const second = await top();
  assert.ok(second < first);
  assert.equal((first - second) % 42, 0);
  assert.ok(state.turns[0].position.offset > 0);
  await click("上一页");
  await expect.poll(top).toBe(first);
  await click("下一页");
  await expect.poll(top).toBe(second);
  await expect.poll(() => state.turns.length).toBe(3);
  await click("书架");
  await open();
  await expect.poll(top).toBe(second);
  await page.setViewportSize({ width: 900, height: 820 });
  await click("排版");
  await click("放大字号");
  await click("返回阅读");
  await expect(body).toBeVisible();
  assert.equal(state.turns.length, 3);
  await click("目录");
  await click("跳转章节 第57章 示例");
  await expect(page.getByText("短章正文57")).toBeVisible();
  await click("目录");
  const selected = button("跳转章节 第57章 示例");
  await expect(selected).toBeInViewport();
  await expect(selected).toHaveAttribute("aria-selected", "true");
  const search = page.getByLabel("搜索章节");
  await search.fill("第2章");
  await expect(button("跳转章节 第2章 示例")).toBeInViewport();
  await search.fill("");
  await expect(selected).toBeInViewport();
  await click("跳转章节 第80章 示例");
  await expect(button("下一页")).toBeDisabled();
  await expect.poll(() => state.turns.length).toBe(5);
  await click("全书完");
  await click("书架");
  assert.equal(state.turns.length, 5);
});

test("atomic TXT cache, offline restart, host isolation and reconnect after panel closes", async t => {
  const { page, state, book, button, click, open, start } = await setup(t, "离线");
  await page.evaluate(() => {
    window.persistenceRequests = 0;
    Object.defineProperty(navigator, "storage", { configurable: true, value: {
      async persist() { window.persistenceRequests++; throw new Error("denied"); },
    } });
  });
  const cache = button("阅读 离线").locator("..").getByRole("button", { name: "离线缓存 TXT" });
  state.fail = (name, input) => name === "library.txt" && input.start === 32;
  await cache.click();
  await expect(page.getByText(/缓存操作失败/)).toBeVisible();
  await expect(button("移除本机缓存")).toHaveCount(0);
  state.fail = null;
  await cache.click();
  await expect(button("移除本机缓存")).toBeVisible();
  assert.ok(await page.evaluate(() => window.persistenceRequests > 0));
  await open();
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  state.offline = true;
  await page.context().setOffline(true);
  await click("目录");
  await click("跳转章节 第75章 示例");
  await expect(page.getByText("进度待同步")).toBeVisible();
  await click("下一页");
  await expect(page.getByText("短章正文76")).toBeVisible();
  await page.context().setOffline(false);
  await page.reload();
  await start();
  await open();
  await expect(page.getByText("短章正文76")).toBeVisible();
  await click("上一页");
  await expect(page.getByText("短章正文75")).toBeVisible();
  await page.evaluate(() => window.mount("other"));
  await expect(button("重新加载书架")).toBeVisible();
  await expect(button("阅读 离线")).toHaveCount(0);
  await page.evaluate(() => window.unmount());
  state.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => state.turns.length).toBe(1);
  await expect.poll(async () => (await handlers.get("library.page")({ id: book.id, page: 0 })).book.position.page).toBe(74);
  await page.evaluate(() => window.mount());
  await click("移除本机缓存");
  await expect(button("移除本机缓存")).toHaveCount(0);
  assert.equal(state.calls.filter(name => name === "library.page").length, 0);
});

test("scroll saves genuine movement, failed turns do not advance, older offline writes conflict", async t => {
  const { page, state, book, button, click, open } = await setup(t, "滚动");
  await open();
  await expect(button("继续下一页 →")).toBeAttached();
  await page.mouse.move(150, 280);
  await page.mouse.wheel(0, 410);
  await expect.poll(() => state.turns.length).toBe(1);
  assert.ok(state.turns[0].position.offset > 0);
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  await click("目录");
  state.fail = name => name === "library.page";
  await click("跳转章节 第45章 示例");
  await click("返回原页");
  await expect(button("点击正文下一页")).toBeVisible();
  assert.equal(state.turns.length, 1);
  state.fail = null;
  await handlers.get("library.position")({ id: book.id, position: { page: 50, offset: 0 } });
  await click("下一页");
  await expect(page.getByText(/另一台设备/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^保留本机 \d+\.\d{2}%$/ })).toBeVisible();
  await click("使用主机 62.50%");
  await expect(page.getByText("短章正文51")).toBeVisible();
  assert.equal(state.turns.length, 2);
});

test("progress conflict distinguishes two positions that both round to 76%", async t => {
  const { page, book, button, click, open } = await setup(t, "进度精度");
  await open();
  await click("目录");
  await handlers.get("library.position")({ id: book.id, position: { page: 61, offset: 0.088 } });
  await click("跳转章节 第62章 示例");
  await expect(button("保留本机 76.25%")).toBeVisible();
  await expect(button("使用主机 76.36%")).toBeVisible();
  await click("保留本机 76.25%");
  await expect(page.getByText("短章正文62", { exact: true })).toBeVisible();
  await click("书架");
  await expect(button("阅读 进度精度")).toContainText("读至 76%");
});

test("adjacent chapter headings form a volume tree and prefix both chapter titles", async t => {
  const { page, button, click, open, book } = await setup(t, "大章目录", 390, 780, 0, false, {
    raw: "第1章 大章上\n第2章 初见\n正文第一行。\n第二行。\n第3章 再会\n后续正文。",
    preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await expect(button("折叠大章 第1章 大章上")).toBeVisible();
  await expect(button("跳转章节 第2章 初见")).toBeVisible();
  await click("折叠大章 第1章 大章上");
  await expect(button("展开大章 第1章 大章上")).toBeVisible();
  await expect(button("跳转章节 第2章 初见")).toHaveCount(0);
  await click("展开大章 第1章 大章上");
  await expect(button("跳转章节 第2章 初见")).toBeVisible();
  await page.getByLabel("搜索章节").fill("大章上");
  await expect(button("折叠大章 第1章 大章上")).toBeVisible();
  await page.getByLabel("搜索章节").fill("");
  await click("跳转章节 第2章 初见");
  const body = page.getByRole("button", { name: /点击正文下一页|全书完/ });
  await expect(body).toContainText("第1章 大章上");
  await expect(body).toContainText("第2章 初见");
  const chapterLine = await body.evaluate(root => {
    const node = [...root.querySelectorAll("*")].find(el => el.firstChild?.nodeType === 3 &&
      el.textContent?.includes("正文第一行。"));
    return node?.textContent ?? "";
  });
  assert.ok(chapterLine.startsWith("\u3000\u3000正文第一行。"));
  await click("目录");
  await click("跳转章节 第3章 再会");
  await expect(page.getByRole("button", { name: /点击正文下一页|全书完/ })).toContainText("第1章 大章上");
  await expect(page.getByRole("button", { name: /点击正文下一页|全书完/ })).toContainText("第3章 再会");
});

test("collapsing a volume keeps the directory scroll position", async t => {
  const raw = [];
  for (let volume = 1; volume <= 12; volume++) {
    raw.push(`第${volume}卷 卷${volume}`);
    for (let chapter = 1; chapter <= 20; chapter++) {
      raw.push(`第${chapter}章 章${volume}-${chapter}`);
      raw.push(`正文内容：${volume}-${chapter}。`);
    }
  }
  const { page, button, click, open } = await setup(t, "大章滚动", 390, 780, 0, false, {
    raw: raw.join("\n"), preferences: { mode: "page" },
  });
  await open();
  await click("目录");
  await page.getByLabel("搜索章节").fill("第1章 章8-1");
  await click("跳转章节 第1章 章8-1");
  await click("目录");
  const scroll = page.getByTestId("directory-scroll");
  const scrollTop = () => scroll.evaluate(el => el.scrollTop);
  const collapse = button("折叠大章 第8卷 卷8");
  await expect(collapse).toBeVisible();
  await expect.poll(scrollTop).toBeGreaterThan(0);
  const before = await scrollTop();
  await collapse.click();
  await expect(button("展开大章 第8卷 卷8")).toBeVisible();
  assert.equal(await scrollTop(), before);
  await button("展开大章 第8卷 卷8").click();
  await expect(button("折叠大章 第8卷 卷8")).toBeVisible();
  assert.equal(await scrollTop(), before);
  await scroll.evaluate(el => { el.scrollTop = 0; });
  await click("目录");
  await click("目录");
  await expect.poll(scrollTop).toBeGreaterThan(0);
  await expect(button("跳转章节 第1章 章8-1")).toBeInViewport();
});

test("chapter first lines are indented visually without changing progress offsets", async t => {
  const { page, button, click, open, state, book } = await setup(t, "章首缩进", 390, 780, 0, false, {
    raw: "第一章 初见\n" + Array.from({ length: 30 }, (_, i) => "正文第" + (i + 1) + "行。").join("\n"),
  });
  await open();
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  const body = page.getByRole("button", { name: /点击正文下一页|全书完/ });
  const indented = () => body.evaluate(root => {
    const node = [...root.querySelectorAll("*")].find(el =>
      el.firstChild?.nodeType === 3 && el.textContent?.includes("正文第1行"));
    return node?.textContent?.startsWith("\u3000\u3000正文第1行") ?? false;
  });
  assert.equal(await indented(), true);
  await button("点击正文下一页").click(turnPoint);
  await expect.poll(() => state.turns.length).toBe(1);
  const saved = await handlers.get("library.page")({ id: book.id, page: 0 });
  assert.ok(saved.book.position.charOffset > 0);
});

test("long directory restores after filtering; pages cover every line and reverse across chapters", async t => {
  const { page, button, click, open, state } = await setup(t, "长篇", 325, 560, 1521);
  await open();
  await click("排版");
  await click("翻页");
  await click("返回阅读");
  await click("目录");
  const search = page.getByLabel("搜索章节");
  await search.fill("第1489章");
  await click("跳转章节 第1489章 示例");
  await expect(page.getByText("短章正文1489")).toBeVisible();
  await click("目录");
  const current = button("跳转章节 第1489章 示例");
  await expect(current).toBeInViewport();
  assert.ok(await page.getByRole("button", { name: /跳转章节/ }).count() < 50);
  await search.fill("第9章");
  await search.fill("");
  await expect(current).toBeInViewport();
  await search.fill("第1章");
  await click("跳转章节 第1章 示例");
  const line = page.getByText("行1 测试中文", { exact: false });
  const bounds = () => line.evaluate(el => {
    const outer = el.parentElement.getBoundingClientRect();
    const text = el.getBoundingClientRect();
    const step = parseFloat(getComputedStyle(el).lineHeight);
    return [(outer.top - text.top) / step, outer.height / step, text.height / step];
  });
  await expect(button("下一页")).toBeEnabled();
  const [start, size, total] = await bounds();
  assert.equal(start, 0);
  assert.equal(total, 42);
  await expect.poll(() => state.turns.length).toBe(2);
  for (let n = size; n < total; n += size) {
    await button("点击正文下一页").click(turnPoint);
    await expect.poll(bounds).toEqual([n, size, total]);
    await expect.poll(() => state.turns.length).toBe(2 + n / size);
  }
  await button("点击正文下一页").click(turnPoint);
  await expect(page.getByText("短章正文2", { exact: true })).toBeVisible();
  await expect.poll(() => state.turns.length).toBe(2 + Math.ceil(total / size));
  await click("上一页");
  await expect.poll(bounds).toEqual([Math.floor((total - 1) / size) * size, size, total]);
  const turns = state.turns.length;
  await click("排版");
  await click("滚动");
  await click("返回阅读");
  await expect(button("继续下一页 →")).toBeInViewport();
  await click("书架");
  assert.equal(state.turns.length, turns);
});

test("daemon-only reconnect retries without online event and preserves the latest rapid turn", async t => {
  const { page, button, click, open, state, book } = await setup(t, "重试");
  await button("阅读 重试").locator("..").getByRole("button", { name: "离线缓存 TXT" }).click();
  await expect(button("移除本机缓存")).toBeVisible();
  await open();
  state.offline = true;
  await click("下一页");
  await click("下一页");
  await click("下一页");
  await expect(page.getByText("短章正文4", { exact: true })).toBeVisible();
  await expect(page.getByText("进度待同步")).toBeVisible();
  state.offline = false;
  await expect.poll(() => state.turns.length, { timeout: 15000 }).toBe(1);
  await expect(page.getByText("进度待同步")).toHaveCount(0);
  const saved = await handlers.get("library.page")({ id: book.id, page: 0 });
  assert.equal(saved.book.position.page, 3);
});

test("fullscreen bottom blank lines reserve room for a video window in page and scroll modes", async t => {
  const { page, state, open, click, button } = await setup(t, "全屏留空", 390, 844, 8, true, {
    init: mockNativeScreen, preferences: { mode: "page" },
  });
  await open();
  await click("排版");
  await expect(page.getByText("全屏底部留空", { exact: true })).toBeVisible();
  await click("增加全屏底部留空");
  await click("增加全屏底部留空");
  await click("增加全屏底部留空");
  await expect(page.getByText("3 行", { exact: true })).toBeVisible();
  await expect.poll(async () => (await handlers.get("library.list")({})).preferences.fullscreenBottomLines).toBe(3);
  await click("返回阅读");
  assert.equal(await button("点击正文下一页").evaluate(el => parseFloat(getComputedStyle(el).paddingBottom)), 10);

  await click("全屏");
  await expect(page.getByTestId("reader-fullscreen")).toBeVisible();
  const pageMetrics = await button("点击正文下一页").evaluate(root => {
    const body = [...root.querySelectorAll("*")].find(node =>
      getComputedStyle(node).position === "absolute" && node.firstChild?.nodeType === 3 &&
      node.checkVisibility({ opacityProperty: true }));
    if (!body) return null;
    const rootBox = root.getBoundingClientRect();
    const clip = body.parentElement.getBoundingClientRect();
    return {
      padding: parseFloat(getComputedStyle(root).paddingBottom),
      gap: rootBox.bottom - clip.bottom,
      stride: parseFloat(getComputedStyle(body).lineHeight),
    };
  });
  assert.ok(pageMetrics);
  assert.equal(pageMetrics.stride, 42);
  assert.equal(pageMetrics.padding, 3 * pageMetrics.stride);
  assert.ok(pageMetrics.gap >= 3 * pageMetrics.stride - 0.5);

  const finger = await drag(page);
  await finger.move(-130, 0);
  const preview = page.getByTestId("preview-next");
  await expect(preview).toBeInViewport();
  const previewPadding = await preview.evaluate(el => parseFloat(getComputedStyle(el).paddingBottom));
  assert.equal(previewPadding, 3 * pageMetrics.stride);
  await finger.release(true);
  await expect(preview).toHaveCount(0);

  await longPress(page);
  await expect(page.getByTestId("reader-fullscreen")).toHaveCount(0);
  await click("排版");
  await click("滚动");
  await click("返回阅读");
  await click("全屏");
  const scrollMetrics = await page.getByTestId("reading-surface").evaluate(root => {
    const scroller = [...root.querySelectorAll("*")].find(node => /auto|scroll/.test(getComputedStyle(node).overflowY));
    if (!scroller) return null;
    return {
      margin: parseFloat(getComputedStyle(scroller).marginBottom),
      gap: root.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom,
    };
  });
  assert.ok(scrollMetrics);
  assert.equal(scrollMetrics.margin, 3 * pageMetrics.stride);
  assert.ok(scrollMetrics.gap >= 3 * pageMetrics.stride - 0.5);

  await longPress(page);
  await expect(page.getByTestId("reader-fullscreen")).toHaveCount(0);
  await click("书架");
  await open();
  await click("排版");
  await expect(page.getByText("3 行", { exact: true })).toBeVisible();
  await click("返回阅读");
  assert.equal(state.turns.length, 0);
});
