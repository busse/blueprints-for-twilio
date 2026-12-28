// Checks the link check's offline allowance for the public repository: a
// link into it passes only when it names a path that exists in the working
// tree, with /tree/ for a directory and /blob/ for a file.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  isPublicRepositoryTarget,
  publicRepositoryUrl,
  repositoryLinkProblem,
} from "../scripts/check-links.ts";

const makeTree = (): string => {
  const treeDirectory = mkdtempSync(join(tmpdir(), "repository-links-"));
  mkdirSync(join(treeDirectory, "blueprints", "supervision-loop"), { recursive: true });
  writeFileSync(join(treeDirectory, "LICENSE"), "MIT License\n");
  return treeDirectory;
};

describe("links into the public repository", () => {
  const treeDirectory = makeTree();

  it("are told apart from other GitHub links", () => {
    assert.equal(isPublicRepositoryTarget(publicRepositoryUrl), true);
    assert.equal(isPublicRepositoryTarget(`${publicRepositoryUrl}/issues`), true);
    assert.equal(isPublicRepositoryTarget(`${publicRepositoryUrl}-archive`), false);
    assert.equal(isPublicRepositoryTarget("https://github.com/twilio-labs/Agent2Human"), false);
  });

  it("pass for the repository, its issues, and paths that exist", () => {
    for (const target of [
      publicRepositoryUrl,
      `${publicRepositoryUrl}/issues`,
      `${publicRepositoryUrl}/tree/main/blueprints/supervision-loop`,
      `${publicRepositoryUrl}/blob/main/LICENSE`,
    ]) {
      assert.equal(repositoryLinkProblem(target, treeDirectory), null, target);
    }
  });

  it("fail for a missing path, the wrong kind, another branch, or a path that leaves the tree", () => {
    for (const target of [
      `${publicRepositoryUrl}/tree/main/blueprints/missing`,
      `${publicRepositoryUrl}/tree/main/LICENSE`,
      `${publicRepositoryUrl}/blob/main/blueprints/supervision-loop`,
      `${publicRepositoryUrl}/tree/develop/blueprints/supervision-loop`,
      `${publicRepositoryUrl}/blob/main/../LICENSE`,
      `${publicRepositoryUrl}/pulls`,
    ]) {
      assert.notEqual(repositoryLinkProblem(target, treeDirectory), null, target);
    }
  });
});
