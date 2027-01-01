/**
 * 把代码块的行号从独立的行号栏移到对应的代码行上。
 *
 * 行号栏里每个行号的高度是固定的，而导出 PDF 时过长的代码会换行，两列分开排版就会错位。
 * 该函数会被序列化后注入页面执行，不能引用外部变量。
 */
export function attachLineNumbers(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>(".cm-editor").forEach((editor) => {
    // CodeMirror 会在行号栏开头放一个隐藏元素用于撑开宽度，不是真实行号
    const numbers = Array.from(
      editor.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement")
    ).filter((element) => element.style.visibility !== "hidden");
    const lines = editor.querySelectorAll<HTMLElement>(".cm-line");
    if (numbers.length === 0 || numbers.length !== lines.length) return;

    const labels = numbers.map((element) => element.textContent ?? "");
    const width = Math.max(...labels.map((label) => label.length));
    editor.style.setProperty("--pdf-line-number-width", `${width}ch`);
    lines.forEach((line, index) => {
      line.dataset.lineNumber = labels[index];
    });
    editor.querySelector(".cm-gutters")?.remove();
  });
}

export const LINE_NUMBER_STYLE = `
          .electron-export-container .cm-line[data-line-number] {
            position: relative;
            padding-left: calc(var(--pdf-line-number-width) + 16px) !important;
          }
          .electron-export-container .cm-line[data-line-number]::before {
            content: attr(data-line-number);
            position: absolute;
            left: 0;
            width: var(--pdf-line-number-width);
            text-align: right;
            color: var(--text-color-3);
          }`;
