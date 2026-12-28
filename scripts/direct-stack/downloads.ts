// Downloads the three programs once, and refuses a file whose hash differs
// from the one in settings.ts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";

import { DOWNLOADS, PATHS, programFolder, type Download } from "./settings";

export const hashMatches = (content: Uint8Array, download: Pick<Download, "hash" | "hashAlgorithm" | "hashEncoding">): boolean =>
  createHash(download.hashAlgorithm).update(content).digest(download.hashEncoding) === download.hash;

const fetchProgram = async (download: Download): Promise<void> => {
  const folder = programFolder(download.name);
  if (existsSync(folder)) return;
  console.log(`Downloading ${download.name} ${download.version}.`);
  const response = await fetch(download.url);
  if (!response.ok) throw new Error(`The download of ${download.name} failed with HTTP ${response.status}: ${download.url}`);
  const content = new Uint8Array(await response.arrayBuffer());
  if (!hashMatches(content, download)) {
    throw new Error(`The download of ${download.name} does not match its expected hash, so it was not used: ${download.url}`);
  }
  // Unpacked beside its final place and then renamed, so an interrupted run
  // never leaves half a program behind.
  const archive = `${folder}.archive`;
  const partial = `${folder}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  writeFileSync(archive, content);
  execFileSync("tar", ["-xf", archive, "-C", partial]);
  rmSync(archive);
  renameSync(partial, folder);
};

export const fetchPrograms = async (): Promise<void> => {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("The direct stack runs on a Mac with Apple silicon only. On another computer, use Docker and supabase start.");
  }
  mkdirSync(PATHS.downloads, { recursive: true });
  for (const download of DOWNLOADS) await fetchProgram(download);
};
