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

test("style: hero meta line colour/weight unchanged (owner decision)", () => {
  const src = readFileSync(`${ROOT}adapters/web/render.ts`, "utf8");
  assert.ok(
    src.includes(
      ".hero-copy .meta{font-size:13px;opacity:1;margin:10px 0;text-shadow:0 1px 6px rgba(0,0,0,.6)}",
    ),
    "hero meta line keeps its original treatment",
  );
});
