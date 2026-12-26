import assert from "node:assert/strict";
import { win32 } from "node:path";
import { test } from "node:test";
import { checkWindowsPath, windowsPathKey } from "../windows-path.ts";

test("Windows virtual paths use single-unit case pairs, not Unicode string folding", () => {
  assert.equal(windowsPathKey("C:\\À\\ΟΣ.txt"), windowsPathKey("c:\\à\\οσ.TXT"));
  assert.equal(windowsPathKey("ᾀᾳῃῳ"), windowsPathKey("ᾈᾼῌῼ"));
  for (const [a, b] of [["ა", "Ა"], ["ɀ", "Ɀ"], ["K", "K"], ["İ", "i\u0307"], ["ẞ", "ß"], ["𐐀", "𐐨"], ["ı", "I"]]) {
    assert.notEqual(windowsPathKey(a), windowsPathKey(b));
  }
});

test("Windows patch paths reject ambiguous names and streams", () => {
  assert.throws(() => checkWindowsPath("//host/share:stream/file"), /Invalid Windows path component/);
  for (const part of ["aux.md", "COM¹", "NUL .txt", "a.", "a ", "file:stream", "a?"]) {
    assert.throws(() => checkWindowsPath(`C:\\项目\\${part}`), /Invalid Windows path component/, part);
  }
});

test("Windows device namespace roots are not filesystem shares", () => {
  for (const path of [
    "//./NUL", "//./pipe/name", "//?/pipe/name", "//?/COM1",
    "//?/GLOBALROOT/Device/HarddiskVolume1/file", "//?/C:stream/file",
    "//host/PIPE/name", "//?/UNC/host/pipe/name",
    "//host/mailslot/name", "//?/UNC/host/MAILSLOT/name",
  ]) {
    const resolved = win32.resolve("C:/work", path);
    assert.throws(() => checkWindowsPath(resolved), /Invalid Windows device path/, path);
  }
});

test("Windows patch paths allow drive, UNC and extended-length roots", () => {
  for (const path of ["C:/项目/a b", "//?/UNC/host/share/file", "\\\\host\\share\\com10.txt", "\\\\?\\C:\\auxiliary.md", "//host/share/pipe/file", "//?/UNC/pipe/share/file"]) {
    checkWindowsPath(path);
  }
});
