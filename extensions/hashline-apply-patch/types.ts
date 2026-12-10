import type { Stats } from "node:fs";

export type Line = { text: string; ending: string };

export type Chunk = {
  changeContext?: string;
  oldLines: string[];
  newLines: string[];
  contexts: [number, number][];
  eof: boolean;
};

export type Hunk = {
  kind: "add" | "update" | "delete";
  path: string;
  movePath?: string;
  contents: string;
  chunks: Chunk[];
};

export type Snapshot = {
  path: string;
  logicalPath: string;
  info?: Stats;
  mode?: number;
  raw: string | undefined;
};

export type Change = {
  source: Snapshot;
  destination?: Snapshot;
  contents: string | undefined;
  kind: Hunk["kind"];
};
