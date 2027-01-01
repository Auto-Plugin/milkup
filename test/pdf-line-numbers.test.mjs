import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { attachLineNumbers } from "../src/main/pdfLineNumbers.ts";

function render(numbers, lines) {
  const { document } = new Window();
  document.body.innerHTML = `
    <div class="cm-editor">
      <div class="cm-gutters"><div class="cm-gutter cm-lineNumbers">
        <div class="cm-gutterElement" style="height: 0px; visibility: hidden">99</div>
        ${numbers.map((n) => `<div class="cm-gutterElement" style="height: 20px">${n}</div>`).join("")}
      </div></div>
      <div class="cm-content">${lines.map((l) => `<div class="cm-line">${l}</div>`).join("")}</div>
    </div>`;
  return document.body;
}

test("attachLineNumbers: 行号跟随对应的代码行，并移除独立的行号栏", () => {
  const root = render([9, 10], ["short", "a very long line"]);
  attachLineNumbers(root);

  const lines = [...root.querySelectorAll(".cm-line")];
  assert.deepEqual(
    lines.map((line) => line.dataset.lineNumber),
    ["9", "10"]
  );
  assert.equal(root.querySelector(".cm-gutters"), null);
  assert.equal(
    root.querySelector(".cm-editor").style.getPropertyValue("--pdf-line-number-width"),
    "2ch"
  );
});

test("attachLineNumbers: 行号与代码行数量不一致时保持原样", () => {
  const root = render([1], ["one", "two"]);
  attachLineNumbers(root);

  assert.ok(root.querySelector(".cm-gutters"));
  assert.equal(root.querySelector("[data-line-number]"), null);
});
