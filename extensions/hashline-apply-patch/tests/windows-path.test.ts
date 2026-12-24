import assert from "node:assert/strict";
import { win32 } from "node:path";
import { test } from "node:test";
import { checkWindowsPath } from "../windows-path.ts";

test("Windows patch paths reject ambiguous names and streams", () => {
  for (const part of ["aux.md", "COM¹", "NUL .txt", "a.", "a ", "file:stream", "a?"]) {
    assert.throws(() => checkWindowsPath(`C:\\项目\\${part}`), /Invalid Windows path component/, part);
  }
});

test("Windows device namespace roots are not filesystem shares", () => {
  for (const path of ["//./NUL", "//./pipe/name", "//?/pipe/name", "//?/COM1"]) {
    const resolved = win32.resolve("C:/work", path);
    assert.throws(() => checkWindowsPath(resolved), /Invalid Windows device path/, path);
  }
});

test("Windows patch paths allow drive, UNC and extended-length roots", () => {
  for (const path of ["C:/项目/a b", "//?/UNC/host/share/file", "\\\\host\\share\\com10.txt", "\\\\?\\C:\\auxiliary.md"]) {
    checkWindowsPath(path);
  }
});
