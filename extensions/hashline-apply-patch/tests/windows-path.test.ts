import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWindowsPath } from "../windows-path.ts";

test("Windows patch paths reject ambiguous names and streams", () => {
  for (const part of ["aux.md", "COM¹", "NUL .txt", "a.", "a ", "file:stream", "a?"]) {
    assert.throws(() => checkWindowsPath(`C:\\项目\\${part}`), /Invalid Windows/);
  }
});

test("Windows device namespace roots are not filesystem shares", () => {
  for (const path of ["\\\\.\\NUL", "\\\\.\\COM1", "\\\\.\\pipe\\name"]) {
    assert.throws(() => checkWindowsPath(path), /Invalid Windows/);
  }
});
test("Windows patch paths allow drive, UNC and extended-length roots", () => {
  for (const path of ["C:/项目/a b", "\\\\host\\share\\com10.txt", "\\\\?\\C:\\auxiliary.md"]) {
    checkWindowsPath(path);
  }
});
