import { describe, expect, it } from "vite-plus/test";

import { normalizeDesktopUpdateReleaseNotes } from "../apps/desktop/src/updates/releaseNotes.ts";
import {
  buildForkReleaseNotes,
  compareNightlyTags,
  formatForkCommitBullet,
  parseNightlyTag,
  parseUpstreamReleaseBody,
} from "./release-notes.ts";

const UPSTREAM_6872 = [
  "**v0.1.19-nightly.20261227.6872** · 69 changes from 31 contributors",
  "",
  "- **Revert files safely.** Reverting a thread preserves ignored files.",
  "- **Copy spreadsheet cells.** Copy selected CSV and TSV cells intact.",
  "",
  "### Plus 58 more bug fixes and performance improvements.",
  "",
  "<details>",
  "<summary>Full changelog</summary>",
  "",
  "## What's Changed",
  "* fix(server): keep ignored files by @alice in https://github.com/pingdotgg/t3code/pull/101",
  "* fix(web): copy CSV cells by @bob in https://github.com/pingdotgg/t3code/pull/102",
  "* chore: bump deps by @dependabot[bot] in https://github.com/pingdotgg/t3code/pull/103",
  "",
  "</details>",
].join("\n");

const UPSTREAM_6859 = [
  "**v0.1.19-nightly.20261227.6859** · 85 changes from 38 contributors",
  "",
  "- **Shared threads.** Find shared threads and stop sharing them from Settings.",
  "",
  "### Plus 71 more bug fixes and performance improvements.",
  "",
  "<details>",
  "<summary>Full changelog</summary>",
  "",
  "## What's Changed",
  "* feat(web): shared threads by @alice in https://github.com/pingdotgg/t3code/pull/98",
  "* fix(server): keep results by @carol in https://github.com/pingdotgg/t3code/pull/99",
  "",
  "</details>",
].join("\n");

const UPSTREAM_BUGFIX_ONLY = [
  "**v0.1.18-nightly.20261226.6805** · 1 change from 1 contributor",
  "",
  "**1 bug fix.**",
  "",
  "<details>",
  "<summary>Full changelog</summary>",
  "",
  "## What's Changed",
  "* fix(server): restore token by @dave in https://github.com/pingdotgg/t3code/pull/90",
  "",
  "</details>",
].join("\n");

/** Mimics GitHub's Atom feed HTML rendering of the summary markdown. */
function renderSummaryLikeGitHubAtom(markdown: string): string {
  const [beforeDetails = "", afterDetails] = markdown.split("<details>");
  const htmlBlocks = beforeDetails
    .trim()
    .split(/\n\n+/)
    .map((block) => {
      const lines = block.split("\n");
      if (lines.every((line) => line.startsWith("- "))) {
        const lis = lines
          .map(
            (line) =>
              `<li>${line.slice(2).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")}</li>`,
          )
          .join("\n");
        return `<ul>\n${lis}\n</ul>`;
      }
      if (lines.length === 1 && lines[0]!.startsWith("### ")) {
        return `<h3>${lines[0]!.slice(4)}</h3>`;
      }
      return `<p>${block.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")}</p>`;
    })
    .join("\n");
  return afterDetails === undefined ? htmlBlocks : `${htmlBlocks}\n<details>${afterDetails}`;
}

describe("fork release notes", () => {
  it("parses and orders upstream and fork nightly tags numerically", () => {
    expect(parseNightlyTag("v0.1.19-nightly.20261227.6872")).toEqual({
      major: 0,
      minor: 1,
      patch: 19,
      date: 20261227,
      build: 6872,
      isFork: false,
    });
    expect(parseNightlyTag("v0.1.19-nightly.20261227.100060")?.isFork).toBe(true);
    expect(parseNightlyTag("v0.1.18")).toBeNull();
    expect(
      compareNightlyTags("v0.1.9-nightly.20261110.4446", "v0.1.19-nightly.20261227.6872"),
    ).toBeLessThan(0);
  });

  it("formats scoped and unscoped fork commits cleanly", () => {
    expect(
      formatForkCommitBullet("fork(usage): toggle to hide Cost column in model breakdown"),
    ).toBe("- **Fork (usage).** Toggle to hide Cost column in model breakdown.");
    expect(
      formatForkCommitBullet("fork: use client-runtime relative-time helper in settings"),
    ).toBe("- **Fork.** Use client-runtime relative-time helper in settings.");
    expect(formatForkCommitBullet("fork(cli): t3 update keeps custom release URL")).toBe(
      "- **Fork (cli).** t3 update keeps custom release URL.",
    );
  });

  it("reuses upstream nightly notes verbatim when a single nightly advances with no fork commits", () => {
    const markdown = buildForkReleaseNotes({
      version: "0.1.19-nightly.20261227.100060",
      baseTag: "v0.1.19-nightly.20261227.6872",
      previousBaseTag: "v0.1.19-nightly.20261227.6859",
      previousForkTag: "v0.1.19-nightly.20261227.100059",
      upstreamReleases: [{ tag: "v0.1.19-nightly.20261227.6872", body: UPSTREAM_6872 }],
      forkCommits: [],
    });

    for (const input of [markdown, renderSummaryLikeGitHubAtom(markdown)]) {
      const normalized = normalizeDesktopUpdateReleaseNotes(
        input,
        "0.1.19-nightly.20261227.100060",
        "nightly",
      );
      expect(normalized.releaseNotes).toEqual([
        {
          version: "0.1.19-nightly.20261227.100060",
          releasedAt: "2026-12-27",
          stats: "69 changes from 31 contributors",
          items: [
            "**Revert files safely.** Reverting a thread preserves ignored files.",
            "**Copy spreadsheet cells.** Copy selected CSV and TSV cells intact.",
          ],
          totalItems: 2,
          footer: "Plus 58 more bug fixes and performance improvements.",
        },
      ]);
    }
    expect(markdown).not.toContain("### Fork");
    expect(markdown).toContain("Upstream base: `v0.1.19-nightly.20261227.6872`");
  });

  it("combines multiple upstream nightlies and appends fork changes only when present", () => {
    const markdown = buildForkReleaseNotes({
      version: "0.1.19-nightly.20261227.100060",
      baseTag: "v0.1.19-nightly.20261227.6872",
      previousBaseTag: "v0.1.19-nightly.20261226.6820",
      previousForkTag: "v0.1.19-nightly.20261226.100059",
      upstreamReleases: [
        { tag: "v0.1.19-nightly.20261227.6872", body: UPSTREAM_6872 },
        { tag: "v0.1.19-nightly.20261227.6859", body: UPSTREAM_6859 },
        { tag: "v0.1.18-nightly.20261226.6805", body: UPSTREAM_BUGFIX_ONLY },
      ],
      forkCommits: [
        {
          sha: "6baaaa4be48",
          subject: "fork(usage): toggle to hide Cost column in model breakdown",
        },
      ],
    });

    for (const input of [markdown, renderSummaryLikeGitHubAtom(markdown)]) {
      const normalized = normalizeDesktopUpdateReleaseNotes(
        input,
        "0.1.19-nightly.20261227.100060",
        "nightly",
      );
      expect(normalized.releaseNotes).toEqual([
        {
          version: "0.1.19-nightly.20261227.100060",
          releasedAt: "2026-12-27",
          stats: "155 changes from 4 contributors · 1 fork change",
          items: [
            "**Revert files safely.** Reverting a thread preserves ignored files.",
            "**Copy spreadsheet cells.** Copy selected CSV and TSV cells intact.",
            "**Shared threads.** Find shared threads and stop sharing them from Settings.",
            "**Fork (usage).** Toggle to hide Cost column in model breakdown.",
          ],
          totalItems: 4,
          footer: "Plus 130 more bug fixes and performance improvements.",
        },
      ]);
    }
    expect(markdown).toContain("### Fork\n\n- **Fork (usage).**");
    expect(markdown).toContain(
      "- fork(usage): toggle to hide Cost column in model breakdown (6baaaa4be48)",
    );
  });

  it("shows only fork changes when no new upstream nightly was synced", () => {
    const markdown = buildForkReleaseNotes({
      version: "0.1.18-nightly.20261220.100053",
      baseTag: "v0.1.18-nightly.20261220.6517",
      previousBaseTag: "v0.1.18-nightly.20261220.6517",
      previousForkTag: "v0.1.18-nightly.20261220.100052",
      upstreamReleases: [],
      forkCommits: [
        {
          sha: "55e1cc125c1",
          subject: "fork(pr-watch): list passed check names and poll GitHub checks",
        },
      ],
    });

    for (const input of [markdown, renderSummaryLikeGitHubAtom(markdown)]) {
      const normalized = normalizeDesktopUpdateReleaseNotes(
        input,
        "0.1.18-nightly.20261220.100053",
        "nightly",
      );
      expect(normalized.releaseNotes).toEqual([
        {
          version: "0.1.18-nightly.20261220.100053",
          releasedAt: "2026-12-20",
          stats: "1 fork change",
          items: ["**Fork (pr-watch).** List passed check names and poll GitHub checks."],
          totalItems: 1,
        },
      ]);
    }
  });

  it("keeps bulletless upstream releases in the intro when no fork changes exist, and folds them into the footer when fork changes exist", () => {
    const upstreamOnly = buildForkReleaseNotes({
      version: "0.1.18-nightly.20261226.100059",
      baseTag: "v0.1.18-nightly.20261226.6805",
      previousBaseTag: "v0.1.18-nightly.20261225.6803",
      previousForkTag: "v0.1.18-nightly.20261225.100058",
      upstreamReleases: [{ tag: "v0.1.18-nightly.20261226.6805", body: UPSTREAM_BUGFIX_ONLY }],
      forkCommits: [],
    });
    expect(
      normalizeDesktopUpdateReleaseNotes(upstreamOnly, "0.1.18-nightly.20261226.100059", "nightly")
        .releaseNotes,
    ).toEqual([
      {
        version: "0.1.18-nightly.20261226.100059",
        releasedAt: "2026-12-26",
        stats: "1 change from 1 contributor",
        intro: "1 bug fix.",
        items: [],
        totalItems: 1,
      },
    ]);

    const withFork = buildForkReleaseNotes({
      version: "0.1.18-nightly.20261226.100059",
      baseTag: "v0.1.18-nightly.20261226.6805",
      previousBaseTag: "v0.1.18-nightly.20261225.6803",
      previousForkTag: "v0.1.18-nightly.20261225.100058",
      upstreamReleases: [{ tag: "v0.1.18-nightly.20261226.6805", body: UPSTREAM_BUGFIX_ONLY }],
      forkCommits: [{ sha: "abc1234", subject: "fork(usage): hide Cost column" }],
    });
    expect(
      normalizeDesktopUpdateReleaseNotes(withFork, "0.1.18-nightly.20261226.100059", "nightly")
        .releaseNotes,
    ).toEqual([
      {
        version: "0.1.18-nightly.20261226.100059",
        releasedAt: "2026-12-26",
        stats: "1 change from 1 contributor · 1 fork change",
        items: ["**Fork (usage).** Hide Cost column."],
        totalItems: 1,
        footer: "Plus 1 more bug fix.",
      },
    ]);
  });

  it("excludes bots when parsing upstream full changelog authors", () => {
    const parsed = parseUpstreamReleaseBody("v0.1.19-nightly.20261227.6872", UPSTREAM_6872);
    expect([...parsed.authors].sort()).toEqual(["alice", "bob"]);
  });
});
