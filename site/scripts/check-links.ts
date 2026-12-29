// Checks every internal link in the built site: each href and src that
// points inside the site must name a file in dist/, and a link with a
// fragment must name an id on the target page. External links are listed by
// count only, since this check makes no network calls.
//
// One external address is checked offline: the project's public repository.
// It holds the same files as this working tree, so a link into it is
// checked against this tree, whether or not the repository is reachable.
// See publicRepositoryUrl.
//
//   npm run build
//   npm run check:links

import { existsSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

import {
  builtSiteDirectory,
  siteDirectory,
  elementIds,
  linkTargets,
  listBuiltPages,
  readBuiltFile,
  type BuiltFile,
} from "./built-site.ts";

/**
 * The project's public repository on GitHub. Until it's published, a request
 * to it would fail, and this check makes no network calls in any case. Its
 * main branch holds the same files as this working tree, so each link into
 * it is checked here: it must be the repository itself, its issues, its releases, or a
 * /tree/main/ or /blob/main/ path that names a directory or a file in this
 * tree. Any other link into the repository is reported as broken.
 */
export const publicRepositoryUrl = "https://github.com/busse/blueprints-for-twilio";

/** The root of this working tree, which the public repository mirrors. */
export const workingTreeDirectory = join(siteDirectory, "..");

/** Why a link into the public repository is broken, or null when it isn't. */
export const repositoryLinkProblem = (target: string, treeDirectory: string): string | null => {
  const rest = target.slice(publicRepositoryUrl.length).split("#", 1)[0] ?? "";
  if (rest === "" || rest === "/" || rest === "/issues" || rest === "/releases") return null;
  const match = /^\/(tree|blob)\/main\/(.+?)\/?$/.exec(rest);
  if (!match) return "not a /tree/main/ or /blob/main/ path in the public repository";
  const [, kind, path = ""] = match;
  if (path.split("/").includes("..")) return "the path leaves the repository";
  const absolutePath = join(treeDirectory, decodeURIComponent(path));
  if (!existsSync(absolutePath)) return `${path} doesn't exist in this working tree`;
  const isDirectory = statSync(absolutePath).isDirectory();
  if (kind === "tree" && !isDirectory) return `${path} is a file, so the link needs /blob/`;
  if (kind === "blob" && isDirectory) return `${path} is a directory, so the link needs /tree/`;
  return null;
};

export const isPublicRepositoryTarget = (target: string): boolean =>
  target.startsWith(publicRepositoryUrl) &&
  /^(?:$|[/#?])/.test(target.slice(publicRepositoryUrl.length));

export type BrokenLink = {
  page: string;
  target: string;
  reason: string;
};

const externalPattern = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

export const isInternalTarget = (target: string): boolean =>
  target.length > 0 && !externalPattern.test(target);

/** The URL directory a built page is served from, such as /costs/ for costs/index.html. */
export const pageDirectory = (pagePath: string): string => {
  const directory = posix.dirname(`/${pagePath}`);
  return directory.endsWith("/") ? directory : `${directory}/`;
};

/** The file in dist/ that a URL path would serve, or null when none does. */
export const resolveBuiltPath = (urlPath: string, siteDirectory: string): string | null => {
  const decodedPath = decodeURIComponent(urlPath);
  const candidates = decodedPath.endsWith("/")
    ? [`${decodedPath}index.html`]
    : [decodedPath, `${decodedPath}.html`, `${decodedPath}/index.html`];
  for (const candidate of candidates) {
    const absolutePath = join(siteDirectory, candidate);
    if (existsSync(absolutePath) && statSync(absolutePath).isFile()) return absolutePath;
  }
  return null;
};

export const findBrokenLinks = (
  pages: BuiltFile[],
  siteDirectory: string,
  readPage: (file: BuiltFile) => string,
  treeDirectory: string = workingTreeDirectory,
): { broken: BrokenLink[]; internalCount: number; externalCount: number; repositoryCount: number } => {
  const pageByAbsolutePath = new Map(pages.map((page) => [page.absolutePath, page]));
  const idsByPage = new Map<string, Set<string>>();
  const idsFor = (page: BuiltFile): Set<string> => {
    const cached = idsByPage.get(page.absolutePath);
    if (cached) return cached;
    const ids = elementIds(readPage(page));
    idsByPage.set(page.absolutePath, ids);
    return ids;
  };

  const broken: BrokenLink[] = [];
  let internalCount = 0;
  let externalCount = 0;
  let repositoryCount = 0;

  for (const page of pages) {
    for (const target of linkTargets(readPage(page))) {
      if (isPublicRepositoryTarget(target)) {
        repositoryCount += 1;
        const problem = repositoryLinkProblem(target, treeDirectory);
        if (problem !== null) broken.push({ page: page.path, target, reason: problem });
        continue;
      }
      if (!isInternalTarget(target)) {
        externalCount += 1;
        continue;
      }
      internalCount += 1;
      const [pathAndQuery = "", fragment = ""] = target.split("#", 2);
      const [pathOnly = ""] = pathAndQuery.split("?", 1);
      const urlPath =
        pathOnly === ""
          ? `/${page.path}`
          : pathOnly.startsWith("/")
            ? pathOnly
            : posix.join(pageDirectory(page.path), pathOnly) + (pathOnly.endsWith("/") ? "/" : "");
      const resolvedPath = resolveBuiltPath(urlPath, siteDirectory);
      if (resolvedPath === null) {
        broken.push({ page: page.path, target, reason: "no file in the built site" });
        continue;
      }
      if (fragment === "") continue;
      const targetPage = pageByAbsolutePath.get(resolvedPath);
      if (targetPage && !idsFor(targetPage).has(decodeURIComponent(fragment))) {
        broken.push({ page: page.path, target, reason: `no element with id "${fragment}"` });
      }
    }
  }

  return { broken, internalCount, externalCount, repositoryCount };
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const pages = listBuiltPages();
  const { broken, internalCount, externalCount, repositoryCount } = findBrokenLinks(
    pages,
    builtSiteDirectory,
    readBuiltFile,
  );
  for (const link of broken) {
    console.log(`${link.page}  ${link.target}  (${link.reason})`);
  }
  console.log(
    `Checked ${internalCount} internal links on ${pages.length} pages. ` +
      `${broken.length} broken. ${repositoryCount} links into the public repository ` +
      `were checked against this working tree. ` +
      `${externalCount} other external links were not checked.`,
  );
  process.exitCode = broken.length > 0 ? 1 : 0;
}
