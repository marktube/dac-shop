// 暖纸编辑部 warm-paper editorial theme (2026-12-16, owner-chosen
// direction B; docs/STYLE-NOTES.md). These assertions pin the design
// tokens into the shipped customer CSS so a future refactor cannot
// silently drop the theme, and pin the hero meta line the owner
// explicitly asked to leave alone.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ROOT = new URL("..", import.meta.url).pathname;

test("style: warm-paper tokens ship in the customer stylesheet", () => {
  const src = readFileSync(`${ROOT}adapters/web/render.ts`, "utf8");
  for (const token of [
    "--paper:#faf7f2",
    "--ink:#2b2118",
    "--soft:#6f6152",
    "--accent:#8a5a2b",
    "--rule:#e7dccb",
    "--tint:#f3ecdf",
    "'Songti SC','STSong','Noto Serif CJK SC',serif",
  ]) {
    assert.ok(src.includes(token), `missing theme token: ${token}`);
  }
  // Editorial details: ink-ruled serif line heads, desktop menu grid.
  assert.ok(src.includes("border-top:2px solid var(--ink)"), "line head ink rule");
  assert.ok(src.includes(".menu-grid{display:grid"), "desktop menu grid");
});

test("style: about meta line is muted on paper (hero overlay retired 2026-12-16)", () => {
  const src = readFileSync(`${ROOT}adapters/web/render.ts`, "utf8");
  assert.ok(
    src.includes(".about-meta{color:var(--soft);font-size:13px;margin:14px 0 22px}"),
    "about meta line treatment",
  );
  assert.ok(!src.includes(".hero-copy"), "no overlaid hero copy styles remain");
});

test("style: night theme is A 深空启遇 under prefers-color-scheme", () => {
  const src = readFileSync(`${ROOT}adapters/web/render.ts`, "utf8");
  assert.ok(src.includes("@media (prefers-color-scheme:dark)"), "dark media query");
  for (const token of [
    "--paper:#07151f",
    "--ink:#f3f5f8",
    "--soft:#9aafc1",
    "--accent:#f1d29c",
    "--rule:#29404e",
    "--tint:#0d2233",
    "--card:#091c2b",
    "radial-gradient(ellipse at 75% 0,#12293c 0,transparent 55%)",
    "color-scheme:dark",
  ]) {
    assert.ok(src.includes(token), `missing night token: ${token}`);
  }
});
