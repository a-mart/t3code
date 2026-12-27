#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- standalone fork release script with no Effect runtime.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const DEFAULT_UPSTREAM_REPO = "pingdotgg/t3code";
const MAX_UPSTREAM_HIGHLIGHT_RELEASES = 6;
const MAX_FALLBACK_RAW_BULLETS = 8;
const MAX_RELEASE_PAGES = 3;
const MAX_BODY_CHARS = 100_000;

const NIGHTLY_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/;
const DETAILS_OPEN_RE = /<details>\s*<summary>\s*Full changelog\s*<\/summary>/i;
const SUMMARY_HEADER_RE =
  /^\*\*v\S+\*\*\s*·\s*(\d+)\s+changes?(?:\s+from\s+(\d+)\s+contributors?)?$/i;
const PLUS_MORE_RE =
  /^###\s+Plus\s+(\d+)\s+more\s+(bug fixes and performance improvements|bug fix(?:es)?|performance improvements?)\.?$/i;
const STANDALONE_MORE_RE =
  /^\*\*(\d+)\s+(bug fixes and performance improvements|bug fix(?:es)?|performance improvements?)\.?\*\*$/i;
const PR_AUTHOR_RE = /\bby\s+@([a-zA-Z0-9-]+(?:\[bot\])?)\s+in\s+https:\/\/github\.com\//g;
const FORK_COMMIT_RE = /^fork(?:\(([^)]+)\))?!?:\s*(.+)$/i;
const SYNC_COMMIT_RE = /^fork:\s+sync upstream\s+(v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+)\b/;

export interface ParsedNightlyTag {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly date: number;
  readonly build: number;
  readonly isFork: boolean;
}

export interface UpstreamRelease {
  readonly tag: string;
  readonly body: string;
}

export interface ForkCommit {
  readonly sha: string;
  readonly subject: string;
}

export interface ParsedUpstreamRelease {
  readonly tag: string;
  readonly hasSummary: boolean;
  readonly changes: number | undefined;
  readonly contributors: number | undefined;
  readonly bullets: ReadonlyArray<string>;
  readonly rawBullets: ReadonlyArray<string>;
  readonly moreCount: number;
  readonly hasBugFixes: boolean;
  readonly hasPerf: boolean;
  readonly authors: ReadonlySet<string>;
  readonly fullChangelog: string;
}

export interface BuildForkReleaseNotesInput {
  readonly version: string;
  readonly baseTag: string;
  readonly previousBaseTag: string | null;
  readonly previousForkTag: string | null;
  readonly upstreamRepo?: string;
  readonly upstreamReleases: ReadonlyArray<UpstreamRelease>;
  readonly forkCommits: ReadonlyArray<ForkCommit>;
  readonly upstreamCommitFallbackCount?: number | undefined;
  readonly upstreamAuthorFallbackCount?: number | undefined;
}

export function parseNightlyTag(tag: string): ParsedNightlyTag | null {
  const match = NIGHTLY_TAG_RE.exec(tag.trim());
  if (!match) return null;
  const build = Number(match[5]);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    date: Number(match[4]),
    build,
    isFork: build >= 100_000,
  };
}

export function compareNightlyTags(a: string, b: string): number {
  const pa = parseNightlyTag(a);
  const pb = parseNightlyTag(b);
  if (!pa || !pb) return a.localeCompare(b);
  return (
    pa.major - pb.major ||
    pa.minor - pb.minor ||
    pa.patch - pb.patch ||
    pa.date - pb.date ||
    pa.build - pb.build
  );
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function classifyMoreKind(phrase: string): { hasBugFixes: boolean; hasPerf: boolean } {
  const lower = phrase.toLowerCase();
  return {
    hasBugFixes: lower.includes("bug fix"),
    hasPerf: lower.includes("performance"),
  };
}

function formatMoreKind(count: number, hasBugFixes: boolean, hasPerf: boolean): string {
  if (hasBugFixes && hasPerf) return "bug fixes and performance improvements";
  if (hasPerf && !hasBugFixes) {
    return count === 1 ? "performance improvement" : "performance improvements";
  }
  return count === 1 ? "bug fix" : "bug fixes";
}

function extractAuthors(text: string): Set<string> {
  const authors = new Set<string>();
  for (const match of text.matchAll(PR_AUTHOR_RE)) {
    const login = match[1];
    if (login && !login.endsWith("[bot]")) {
      authors.add(login.toLowerCase());
    }
  }
  return authors;
}

function extractRawChangelogBullets(body: string): string[] {
  const bullets: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#{1,6}\s+New Contributors\b/i.test(line) || /^\*\*Full Changelog\*\*/i.test(line)) {
      break;
    }
    if (/^[-*]\s+/.test(line)) {
      bullets.push(line.replace(/^[-*]\s+/, "").trim());
    }
  }
  return bullets;
}

export function parseUpstreamReleaseBody(tag: string, body: string): ParsedUpstreamRelease {
  const detailsMatch = DETAILS_OPEN_RE.exec(body);
  if (!detailsMatch) {
    const rawBullets = extractRawChangelogBullets(body);
    let hasBugFixes = false;
    let hasPerf = false;
    for (const item of rawBullets) {
      if (/^fix(?:\([^)]*\))?!?:/i.test(item)) hasBugFixes = true;
      if (/^perf(?:\([^)]*\))?!?:/i.test(item)) hasPerf = true;
    }
    return {
      tag,
      hasSummary: false,
      changes: rawBullets.length > 0 ? rawBullets.length : undefined,
      contributors: undefined,
      bullets: [],
      rawBullets,
      moreCount: rawBullets.length,
      hasBugFixes: hasBugFixes || !hasPerf,
      hasPerf,
      authors: extractAuthors(body),
      fullChangelog: body.trim(),
    };
  }

  const summaryPart = body.slice(0, detailsMatch.index).trim();
  const fullChangelog = body
    .slice(detailsMatch.index + detailsMatch[0].length)
    .replace(/<\/details>\s*$/i, "")
    .trim();

  let changes: number | undefined;
  let contributors: number | undefined;
  const bullets: string[] = [];
  let moreCount = 0;
  let hasBugFixes = false;
  let hasPerf = false;

  for (const rawLine of summaryPart.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;

    const headerMatch = SUMMARY_HEADER_RE.exec(line);
    if (headerMatch && changes === undefined) {
      changes = Number(headerMatch[1]);
      if (headerMatch[2] !== undefined) contributors = Number(headerMatch[2]);
      continue;
    }

    const plusMatch = PLUS_MORE_RE.exec(line);
    if (plusMatch) {
      moreCount += Number(plusMatch[1]);
      const kind = classifyMoreKind(plusMatch[2] ?? "");
      hasBugFixes ||= kind.hasBugFixes;
      hasPerf ||= kind.hasPerf;
      continue;
    }

    const standaloneMatch = STANDALONE_MORE_RE.exec(line);
    if (standaloneMatch) {
      moreCount += Number(standaloneMatch[1]);
      const kind = classifyMoreKind(standaloneMatch[2] ?? "");
      hasBugFixes ||= kind.hasBugFixes;
      hasPerf ||= kind.hasPerf;
      continue;
    }

    if (/^[-*]\s+/.test(line)) {
      bullets.push(line.replace(/^[-*]\s+/, "").trim());
    }
  }

  return {
    tag,
    hasSummary: true,
    changes,
    contributors,
    bullets,
    rawBullets: [],
    moreCount,
    hasBugFixes,
    hasPerf,
    authors: extractAuthors(fullChangelog),
    fullChangelog,
  };
}

export function formatForkCommitBullet(subject: string): string {
  const trimmed = subject.trim();
  const match = FORK_COMMIT_RE.exec(trimmed);
  if (!match) {
    return `- **Fork.** ${ensureSentenceEnd(trimmed)}`;
  }
  const scope = match[1]?.trim();
  const rawDesc = (match[2] ?? "").trim();
  const desc = ensureSentenceEnd(capitalizeSentenceStart(rawDesc));
  const label = scope ? `**Fork (${scope}).**` : "**Fork.**";
  return `- ${label} ${desc}`;
}

function capitalizeSentenceStart(text: string): string {
  // Capitalize plain leading words ("toggle", "list") while leaving identifiers
  // like "t3", "macOS", "iOS", or "`code`" untouched.
  if (/^[a-z]{2,}(?:\s|$)/.test(text)) {
    return text[0]!.toUpperCase() + text.slice(1);
  }
  return text;
}

function ensureSentenceEnd(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function cleanRawFallbackBullet(item: string): string {
  return item.replace(/\s+by\s+@\S+\s+in\s+https:\/\/github\.com\/\S+$/i, "").trim();
}

export function buildForkReleaseNotes(input: BuildForkReleaseNotesInput): string {
  const version = input.version.replace(/^v/, "");
  const upstreamRepo = input.upstreamRepo ?? DEFAULT_UPSTREAM_REPO;
  const parsedUpstream = input.upstreamReleases.map((release) =>
    parseUpstreamReleaseBody(release.tag, release.body),
  );

  const upstreamBullets: string[] = [];
  const seenBullets = new Set<string>();
  let moreCount = 0;
  let hasBugFixes = false;
  let hasPerf = false;

  const anySummarized = parsedUpstream.some((release) => release.hasSummary);
  if (anySummarized) {
    let highlightReleaseCount = 0;
    for (const release of parsedUpstream) {
      if (release.hasSummary && highlightReleaseCount < MAX_UPSTREAM_HIGHLIGHT_RELEASES) {
        highlightReleaseCount += 1;
        for (const bullet of release.bullets) {
          if (!seenBullets.has(bullet)) {
            seenBullets.add(bullet);
            upstreamBullets.push(`- ${bullet}`);
          }
        }
        moreCount += release.moreCount;
        hasBugFixes ||= release.hasBugFixes;
        hasPerf ||= release.hasPerf;
      } else {
        moreCount += release.bullets.length + release.moreCount;
        hasBugFixes ||= release.hasBugFixes || release.bullets.length > 0;
        hasPerf ||= release.hasPerf;
      }
    }
  } else if (parsedUpstream.length > 0) {
    const allRaw = parsedUpstream.flatMap((release) => release.rawBullets);
    for (const item of allRaw.slice(0, MAX_FALLBACK_RAW_BULLETS)) {
      const cleaned = cleanRawFallbackBullet(item);
      if (cleaned && !seenBullets.has(cleaned)) {
        seenBullets.add(cleaned);
        upstreamBullets.push(`- ${cleaned}`);
      }
    }
    const omitted = Math.max(0, allRaw.length - upstreamBullets.length);
    if (omitted > 0) {
      moreCount += omitted;
      hasBugFixes = true;
    }
  }

  const forkBullets = input.forkCommits.map((commit) => formatForkCommitBullet(commit.subject));

  // Build header stats line: `**v<version>** · <stats>`
  const statParts: string[] = [];
  const single = parsedUpstream.length === 1 ? parsedUpstream[0] : undefined;
  if (single && single.changes !== undefined) {
    statParts.push(
      single.contributors !== undefined
        ? `${plural(single.changes, "change")} from ${plural(single.contributors, "contributor")}`
        : plural(single.changes, "change"),
    );
  } else if (parsedUpstream.length > 0) {
    const summedChanges = parsedUpstream.every((release) => release.changes !== undefined)
      ? parsedUpstream.reduce((sum, release) => sum + (release.changes ?? 0), 0)
      : input.upstreamCommitFallbackCount;
    const uniqueAuthors = new Set<string>();
    for (const release of parsedUpstream) {
      for (const author of release.authors) uniqueAuthors.add(author);
    }
    const contributors =
      uniqueAuthors.size > 0 ? uniqueAuthors.size : input.upstreamAuthorFallbackCount;
    if (summedChanges !== undefined && summedChanges > 0) {
      statParts.push(
        contributors !== undefined && contributors > 0
          ? `${plural(summedChanges, "change")} from ${plural(contributors, "contributor")}`
          : plural(summedChanges, "change"),
      );
    }
  } else if (
    input.previousBaseTag !== null &&
    input.previousBaseTag !== input.baseTag &&
    input.upstreamCommitFallbackCount !== undefined &&
    input.upstreamCommitFallbackCount > 0
  ) {
    statParts.push(
      input.upstreamAuthorFallbackCount !== undefined && input.upstreamAuthorFallbackCount > 0
        ? `${plural(input.upstreamCommitFallbackCount, "change")} from ${plural(input.upstreamAuthorFallbackCount, "contributor")}`
        : plural(input.upstreamCommitFallbackCount, "change"),
    );
  }

  if (input.forkCommits.length > 0) {
    statParts.push(plural(input.forkCommits.length, "fork change"));
  }

  const stats = statParts.length > 0 ? statParts.join(" · ") : `upstream ${input.baseTag}`;
  const header = `**v${version}** · ${stats}`;

  // Build summary section (everything above `<details><summary>Full changelog</summary>`).
  // Never emit plain prose when bullets exist: the app's release-note popover hides
  // bullets whenever a non-bullet intro paragraph is present.
  const summaryBlocks: string[] = [];
  if (upstreamBullets.length > 0) {
    summaryBlocks.push(upstreamBullets.join("\n"));
  }
  if (forkBullets.length > 0) {
    if (upstreamBullets.length > 0) {
      summaryBlocks.push(`### Fork\n\n${forkBullets.join("\n")}`);
    } else {
      summaryBlocks.push(forkBullets.join("\n"));
    }
  }

  const hasAnyBullets = upstreamBullets.length > 0 || forkBullets.length > 0;
  if (moreCount > 0) {
    const kind = formatMoreKind(moreCount, hasBugFixes, hasPerf);
    summaryBlocks.push(
      hasAnyBullets ? `### Plus ${moreCount} more ${kind}.` : `**${moreCount} ${kind}.**`,
    );
  } else if (!hasAnyBullets) {
    summaryBlocks.push(`Upstream ${input.baseTag}.`);
  }

  const summary = [header, ...summaryBlocks].join("\n\n");

  // Build folded `<details><summary>Full changelog</summary>` section.
  const detailLines: string[] = [];
  if (input.previousBaseTag && input.previousBaseTag !== input.baseTag) {
    detailLines.push(
      `Upstream base: \`${input.baseTag}\` (previous: \`${input.previousBaseTag}\`)`,
      `Upstream compare: https://github.com/${upstreamRepo}/compare/${input.previousBaseTag}...${input.baseTag}`,
    );
  } else {
    detailLines.push(
      `Upstream base: \`${input.baseTag}\`${input.previousForkTag ? ` (no upstream changes since \`${input.previousForkTag}\`)` : ""}`,
    );
  }

  const detailBlocks: string[] = [detailLines.join("\n")];
  if (input.forkCommits.length > 0) {
    const forkList = input.forkCommits
      .map((commit) => `- ${commit.subject} (${commit.sha})`)
      .join("\n");
    detailBlocks.push(`### Fork changes\n\n${forkList}`);
  }

  const prefixLen = summary.length + detailBlocks.join("\n\n").length + 120;
  let remainingBudget = MAX_BODY_CHARS - prefixLen;
  let truncated = false;
  for (const release of parsedUpstream) {
    if (!release.fullChangelog) continue;
    const block = `### ${release.tag}\n\n${release.fullChangelog}`;
    if (block.length + 2 > remainingBudget) {
      truncated = true;
      break;
    }
    detailBlocks.push(block);
    remainingBudget -= block.length + 2;
  }
  if (truncated) {
    detailBlocks.push("_Older upstream changelogs omitted; see the upstream compare link above._");
  }

  return `${summary}\n\n<details>\n<summary>Full changelog</summary>\n\n${detailBlocks.join("\n\n")}\n\n</details>\n`;
}

function runCommand(command: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  }).trim();
}

function resolveCommitSha(ref: string): string {
  return runCommand("git", ["rev-parse", `${ref}^{commit}`]);
}

function findLatestMergedNightlyTag(
  ref: string,
  predicate: (parsed: ParsedNightlyTag, tag: string) => boolean,
): string | null {
  const output = runCommand("git", ["tag", "--merged", ref, "--list", "v*-nightly.*"]);
  const tags = output
    .split("\n")
    .map((line) => line.trim())
    .filter((tag) => {
      if (!tag) return false;
      const parsed = parseNightlyTag(tag);
      return parsed !== null && predicate(parsed, tag);
    })
    .sort(compareNightlyTags);
  return tags.at(-1) ?? null;
}

function findUpstreamBaseTag(ref: string): string | null {
  const fromTags = findLatestMergedNightlyTag(ref, (parsed) => !parsed.isFork);
  if (fromTags) return fromTags;

  const log = runCommand("git", [
    "log",
    "--first-parent",
    "--grep=^fork: sync upstream ",
    "-n",
    "1",
    "--format=%s",
    ref,
  ]);
  return SYNC_COMMIT_RE.exec(log)?.[1] ?? null;
}

function findPreviousForkTag(refSha: string): string | null {
  return findLatestMergedNightlyTag(refSha, (parsed, tag) => {
    if (!parsed.isFork) return false;
    try {
      return resolveCommitSha(tag) !== refSha;
    } catch {
      return false;
    }
  });
}

function readForkCommits(
  refSha: string,
  baseTag: string,
  previousForkTag: string | null,
): ForkCommit[] {
  const args = ["log", "--no-merges", "--format=%h%x1f%s", refSha, `^${baseTag}`];
  if (previousForkTag) args.push(`^${previousForkTag}`);
  const output = runCommand("git", args);
  if (!output) return [];
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", subject = ""] = line.split("\x1f");
      return { sha, subject };
    });
}

function readUpstreamGitFallback(
  previousBaseTag: string | null,
  baseTag: string,
): { commits?: number | undefined; authors?: number | undefined } {
  if (!previousBaseTag || previousBaseTag === baseTag) return {};
  try {
    const range = `${previousBaseTag}..${baseTag}`;
    const commits = Number(runCommand("git", ["rev-list", "--count", range]));
    const authorLines = runCommand("git", ["log", "--format=%an", range])
      .split("\n")
      .map((line) => line.trim())
      .filter((name) => name !== "" && !name.endsWith("[bot]"));
    return {
      commits: Number.isFinite(commits) ? commits : undefined,
      authors: new Set(authorLines).size,
    };
  } catch {
    return {};
  }
}

interface GitHubReleaseApiItem {
  readonly tag_name?: string;
  readonly body?: string | null;
  readonly draft?: boolean;
}

function fetchUpstreamNightlyReleases(
  upstreamRepo: string,
  previousBaseTag: string | null,
  baseTag: string,
): UpstreamRelease[] {
  if (previousBaseTag === baseTag) return [];

  if (!previousBaseTag) {
    try {
      const raw = runCommand("gh", ["api", `repos/${upstreamRepo}/releases/tags/${baseTag}`]);
      const parsed = JSON.parse(raw) as GitHubReleaseApiItem;
      if (parsed.tag_name && typeof parsed.body === "string") {
        return [{ tag: parsed.tag_name, body: parsed.body }];
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `release-notes: warning: could not fetch ${upstreamRepo} release ${baseTag}: ${message}\n`,
      );
    }
    return [];
  }

  const matched: UpstreamRelease[] = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page += 1) {
    let items: GitHubReleaseApiItem[];
    try {
      const raw = runCommand("gh", [
        "api",
        `repos/${upstreamRepo}/releases?per_page=100&page=${page}`,
      ]);
      items = JSON.parse(raw) as GitHubReleaseApiItem[];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `release-notes: warning: could not fetch ${upstreamRepo} releases (page ${page}): ${message}\n`,
      );
      break;
    }

    if (!Array.isArray(items) || items.length === 0) break;

    let passedPreviousBase = false;
    for (const item of items) {
      if (item.draft || !item.tag_name) continue;
      const parsed = parseNightlyTag(item.tag_name);
      if (!parsed || parsed.isFork) continue;
      if (compareNightlyTags(item.tag_name, baseTag) > 0) continue;
      if (compareNightlyTags(item.tag_name, previousBaseTag) <= 0) {
        passedPreviousBase = true;
        continue;
      }
      matched.push({ tag: item.tag_name, body: item.body ?? "" });
    }

    if (passedPreviousBase || items.length < 100) break;
  }

  return matched.sort((a, b) => compareNightlyTags(b.tag, a.tag));
}

function parseCliArgs(argv: ReadonlyArray<string>) {
  const options: {
    version?: string | undefined;
    ref: string;
    base?: string | undefined;
    previousTag?: string | undefined;
    upstreamRepo: string;
    output?: string | undefined;
  } = {
    ref: "HEAD",
    upstreamRepo: DEFAULT_UPSTREAM_REPO,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    switch (arg) {
      case "--version":
        options.version = next;
        i += 1;
        break;
      case "--ref":
        if (next) options.ref = next;
        i += 1;
        break;
      case "--base":
        options.base = next;
        i += 1;
        break;
      case "--previous-tag":
        options.previousTag = next;
        i += 1;
        break;
      case "--upstream-repo":
        if (next) options.upstreamRepo = next;
        i += 1;
        break;
      case "--output":
        options.output = next;
        i += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!options.version) {
    throw new Error("Missing required option: --version");
  }
  return options as typeof options & { readonly version: string };
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));
  const refSha = resolveCommitSha(options.ref);
  const baseTag = options.base ?? findUpstreamBaseTag(refSha);
  if (!baseTag) {
    throw new Error("No upstream nightly tag is merged into the target commit.");
  }
  const previousForkTag = options.previousTag ?? findPreviousForkTag(refSha);
  const previousBaseTag = previousForkTag ? findUpstreamBaseTag(previousForkTag) : null;
  const forkCommits = readForkCommits(refSha, baseTag, previousForkTag);
  const upstreamReleases = fetchUpstreamNightlyReleases(
    options.upstreamRepo,
    previousBaseTag,
    baseTag,
  );
  const fallback = readUpstreamGitFallback(previousBaseTag, baseTag);

  const notes = buildForkReleaseNotes({
    version: options.version,
    baseTag,
    previousBaseTag,
    previousForkTag,
    upstreamRepo: options.upstreamRepo,
    upstreamReleases,
    forkCommits,
    upstreamCommitFallbackCount: fallback.commits,
    upstreamAuthorFallbackCount: fallback.authors,
  });

  if (options.output) {
    const resolved = NodePath.resolve(options.output);
    NodeFS.mkdirSync(NodePath.dirname(resolved), { recursive: true });
    const tmp = `${resolved}.tmp`;
    NodeFS.writeFileSync(tmp, notes, "utf8");
    NodeFS.renameSync(tmp, resolved);
  } else {
    process.stdout.write(notes);
  }
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main();
}
