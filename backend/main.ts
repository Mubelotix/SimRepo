import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { compress } from "hono/compress";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { optimize } from 'svgo';
import { JSDOM } from "jsdom";
import fs from "node:fs";
import path from "node:path";
import XYChart from "../shared/packages/xy-chart.js";
import XYChartGithub from "../shared/packages/xy-chart-github.js";
import { convertDataToChartData } from "../shared/common/chart.js";
import { ChartMode } from "../shared/types/chart.js";
import logger from "./logger.js";
import cache, { svgCache, recordCacheHit, recordCacheMiss, getAllCacheStats } from "./cache.js";
import {
  getChartWidthWithSize,
  fixJsdomSvgCasing,
  getBase64Image,
} from "./utils.js";
import {
  CHART_SIZES,
  DEFAULT_BATCH_RANK_PROBABILITY,
  MAX_BATCH_REPO_IDS,
  MAX_BATCH_SIMILAR_REPOS,
  MAX_BATCH_SIMILAR_REPOS_UNAUTHENTICATED,
  MAX_REPOS_PER_REQUEST,
  MAX_SIMILAR_REPOS,
} from "./const.js";
import {
  fetchRepoData,
  fetchRepoSummary,
  searchRepos,
  fetchTrustedBy,
  selectTrustedByRepos,
  fetchLeaderboard,
  fetchSuspiciousLeaderboard,
  fetchSimilarRepos,
  fetchBatchSimilarRepos,
  resolveRepoId,
  resolveRepoName,
  type LeaderboardData,
  type SuspiciousLeaderboardData,
} from "./repos.js";
import { parseChartStyle } from "../shared/packages/chart-style.js";
import {
  isWhitelisted,
  isGithubCamoUserAgent,
  tryFetchRepos,
  tryFetchSimilarRepos,
  RATE_LIMIT_MESSAGE,
  SIMILAR_REPOS_RATE_LIMIT_MESSAGE,
  STARRED_SIMILAR_REPOS_RATE_LIMIT_MESSAGE,
} from "./rate-limiter.js";
import {
  isCachedGithubUserStarred,
  normalizeGithubUserId,
  refreshGithubUserStarred,
} from "./stargazers.js";
import { TrustedByStore } from "./trusted-by.js";
import { githubIpRanges } from "./github-ip-ranges.js";
import { createRepoPageHandler, repoPageUrl } from "./repo-page.js";
import { SITE_URL } from "../shared/common/config.js";

const FRONTEND_DIR = process.env.FRONTEND_DIR || "/app/www";

const SVG_HEADERS = {
  "Content-Type": "image/svg+xml;charset=utf-8",
  "X-Robots-Tag": "noindex",
  "Cache-Control": "public, s-maxage=86400, max-age=86400",
} as const;

const SIMILAR_REPOS_ERROR_HEADER = "X-SimRepo-Error";

// Limits by IPv4 address or IPv6 /64 based on the number of repos being fetched.
// The IP is read from the X-Real-IP header (set by the reverse proxy). Whitelisted
// IPs (e.g. GitHub's CDN proxies) are never limited. Returns a 429 Response when
// the limit is exceeded, otherwise null. Note: the numeric limits are deliberately
// not advertised in the response (no X-RateLimit-* headers, no exact numbers).
function checkRateLimit(c: Context, count: number): Response | null {
  const ip = c.req.header("X-Real-IP") ?? "";
  // Without an IP we can't attribute the request to a client; allow it through.
  if (!ip || isWhitelisted(ip)) return null;
  if (tryFetchRepos(ip, count)) return null;
  return c.text(RATE_LIMIT_MESSAGE, 429);
}

interface SimilarReposAccess {
  isStarred: boolean;
}

// Resolve the shared similar-repositories access policy. Unknown user IDs are
// checked against the IP bucket before refreshing the stargazer cache so callers
// cannot bypass anonymous limits by submitting arbitrary IDs.
async function checkSimilarReposAccess(c: Context): Promise<SimilarReposAccess | Response> {
  const githubUserId = normalizeGithubUserId(c.req.query("user_id"));
  const ip = c.req.header("X-Real-IP") ?? "";
  const whitelisted = isWhitelisted(ip);
  const cachedStarred = isCachedGithubUserStarred(githubUserId);
  let isStarred = cachedStarred;

  if (githubUserId && cachedStarred) {
    if (!tryFetchSimilarRepos({ githubUserId })) {
      return c.text(STARRED_SIMILAR_REPOS_RATE_LIMIT_MESSAGE, 429, {
        [SIMILAR_REPOS_ERROR_HEADER]: "rate-limited",
      });
    }
  } else if (ip && !whitelisted && !tryFetchSimilarRepos({ ip })) {
    return c.text(SIMILAR_REPOS_RATE_LIMIT_MESSAGE, 429, {
      [SIMILAR_REPOS_ERROR_HEADER]: "star-required-rate-limit",
    });
  }

  if (githubUserId && !cachedStarred) {
    isStarred = await refreshGithubUserStarred(githubUserId);
  }

  return { isStarred };
}

interface BatchSimilarReposRequest {
  repoIds: number[];
  rankProbability: number;
}

export function parseBatchSimilarReposRequest(
  value: unknown,
): BatchSimilarReposRequest | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "Request body must be a JSON object";
  }

  const body = value as Record<string, unknown>;
  if (!Array.isArray(body.repo_ids) || body.repo_ids.length === 0) {
    return "repo_ids must be a non-empty array of positive integers";
  }
  if (body.repo_ids.length > MAX_BATCH_REPO_IDS) {
    return `Too many repo ids: max ${MAX_BATCH_REPO_IDS} per request`;
  }

  const repoIds = body.repo_ids as unknown[];
  if (!repoIds.every((id) => Number.isSafeInteger(id) && (id as number) > 0)) {
    return "repo_ids must be a non-empty array of positive integers";
  }

  const rankProbability = body.rank_probability === undefined
    ? DEFAULT_BATCH_RANK_PROBABILITY
    : body.rank_probability;
  if (
    typeof rankProbability !== "number" ||
    !Number.isFinite(rankProbability) ||
    rankProbability <= 0 ||
    rankProbability > 1
  ) {
    return "rank_probability must be a number greater than 0 and at most 1";
  }

  return {
    repoIds: repoIds as number[],
    rankProbability,
  };
}

function getBatchSimilarReposLimit(isStarred: boolean): number {
  return isStarred
    ? MAX_BATCH_SIMILAR_REPOS
    : MAX_BATCH_SIMILAR_REPOS_UNAUTHENTICATED;
}

const startServer = async () => {
  const app = new Hono();
  githubIpRanges.start();
  const indexPath = path.join(FRONTEND_DIR, "index.html");
  const indexHtml = fs.existsSync(indexPath)
    ? fs.readFileSync(indexPath, "utf8")
    : null;
  const trustedBy = new TrustedByStore(undefined, selectTrustedByRepos, fetchTrustedBy);
  trustedBy.start();
  app.use(cors({ exposeHeaders: [SIMILAR_REPOS_ERROR_HEADER] }));
  app.use(compress());

  // Report Camo addresses absent from GitHub's published web/hooks ranges without changing
  // the request response or rate-limit behavior.
  app.use(async (c, next) => {
    const ip = c.req.header("X-Real-IP") ?? "";
    const userAgent = c.req.header("User-Agent");
    if (ip && isGithubCamoUserAgent(userAgent) && !isWhitelisted(ip)) {
      logger.error(`github-camo request from non-whitelisted IP ${ip}`);
    }
    await next();
  });

  // Request logging middleware
  app.use(async (c, next) => {
    const start = Date.now();
    await next();
    const ms = Date.now() - start;
    logger.info(`${c.req.method} ${c.req.path} ${c.res.status} ${ms}ms`);
  });

  app.onError((err, c) => {
    logger.error(`server error: ${err.stack || err}`);
    return c.text("Internal Server Error", 500);
  });

  // Health check endpoint with cache stats
  app.get("/healthz", (c) => {
    return c.json({
      status: "OK",
      commit: process.env.GIT_COMMIT || "unknown",
      cache: getAllCacheStats(),
    }, 200);
  });

  // Serve only README-verified candidates, enriched from the immutable dataset.
  app.get("/trusted-by", (c) => {
    return c.json(
      { repos: trustedBy.entries() },
      200,
      { "Cache-Control": "public, s-maxage=3600, max-age=3600" }
    );
  });

  // Serve star history, logo and repository metadata from repos.sqlite.
  app.get("/repo-data", (c) => {
    const reposParam = c.req.query("repos");
    const repos = (reposParam ?? "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean);

    if (repos.length === 0) {
      return c.json({ data: [], missing: [] });
    }
    if (repos.length > MAX_REPOS_PER_REQUEST) {
      return c.text(`Too many repos: max ${MAX_REPOS_PER_REQUEST} per request`, 400);
    }

    // Fetch first so we only charge the rate limit for repos that actually yield
    // valuable data. Repos that don't exist or have too few datapoints are returned
    // in `missing` and never consume quota.
    const { found, missing } = fetchRepoData(repos);

    const limited = checkRateLimit(c, found.length);
    if (limited) return limited;

    return c.json({ data: found, missing });
  });

  // Autocomplete suggestions for the repo input. Lightweight prefix lookup over
  // repos.sqlite. Deliberately NOT rate-limited: it is a per-keystroke search,
  // not a data-heavy chart request, and should never block typing.
  app.get("/repo-search", (c) => {
    const q = c.req.query("q") ?? "";
    const limit = Math.min(Number(c.req.query("limit") ?? 8) || 8, 20);
    const repos = searchRepos(q, limit);
    return c.json({ repos });
  });

  // Resolve a name or numeric GitHub repository ID to its ID and current name.
  // Used by embeds. Lightweight lookups from
  // repos.sqlite; NOT rate-limited (mirrors /repo-search).
  app.get("/repo-id", (c) => {
    const identifier = (c.req.query("repo") ?? "").trim();
    const repo = resolveRepoName(identifier) ?? identifier;
    if (!repo) {
      return c.text("Repo name required", 400);
    }
    const id = resolveRepoId(repo);
    if (id === null) {
      return c.json({ repo, id: null }, 404);
    }
    return c.json({ repo, id });
  });

  // Similar repositories for a single repo, from the similar_repos table.
  // Paginated: every page returns at most MAX_SIMILAR_REPOS (3) recommendations,
  // and a "page" query param selects which page to fetch (page 1 by default).
  // Unstarred or anonymous requests may only query the first page. Users who
  // starred SimRepo may paginate through all results and get a higher quota.
  // Limits are per IP bucket, or per GitHub user ID for known stargazers.
  app.get("/similar-repos", async (c) => {
    const repo = (c.req.query("repo") ?? "").trim();
    if (!repo) {
      return c.text("Repo name required", 400);
    }
    let page = 1;
    const rawPage = c.req.query("page");
    if (rawPage !== undefined && rawPage !== "") {
      const parsed = Number(rawPage);
      if (!Number.isInteger(parsed) || parsed < 1) {
        return c.text("Invalid page", 400);
      }
      page = parsed;
    }

    const access = await checkSimilarReposAccess(c);
    if (access instanceof Response) return access;

    if (!access.isStarred && page > 1) {
      return c.text(
        `Only the first page of similar repositories is available unless you have starred SimRepo on GitHub`,
        400,
        { [SIMILAR_REPOS_ERROR_HEADER]: "star-required" }
      );
    }

    const similarRepos = fetchSimilarRepos(
      repo,
      (page - 1) * MAX_SIMILAR_REPOS,
      MAX_SIMILAR_REPOS,
    );
    if (similarRepos === null) {
      return c.text("Repo not included in the dataset yet", 404, {
        [SIMILAR_REPOS_ERROR_HEADER]: "not-in-dataset",
      });
    }

    return c.json({ repos: similarRepos });
  });

  // Batch recommendations for a list of repository IDs. Each result samples one
  // input repository and then one of its ranked candidates using a geometric
  // rank distribution. Anonymous callers receive three results; starred users
  // receive the full batch size.
  app.post("/similar-repos/batch", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.text("Invalid JSON body", 400);
    }

    const parsed = parseBatchSimilarReposRequest(body);
    if (typeof parsed === "string") {
      return c.text(parsed, 400);
    }

    const access = await checkSimilarReposAccess(c);
    if (access instanceof Response) return access;

    const limit = getBatchSimilarReposLimit(access.isStarred);
    const repos = fetchBatchSimilarRepos(
      parsed.repoIds,
      limit,
      parsed.rankProbability,
    );
    return c.json({ repos });
  });

  // Sidebar leaderboard (top repos + star-count pyramid), sourced from
  // repos.sqlite. Memoized with a short TTL since the DB is refreshed
  // infrequently; cheap and stable, so not rate-limited.
  let leaderboardCache: { data: LeaderboardData; at: number } | null = null;
  const getLeaderboard = (): LeaderboardData => {
    const now = Date.now();
    if (!leaderboardCache || now - leaderboardCache.at > 10 * 60 * 1000) {
      leaderboardCache = { data: fetchLeaderboard(), at: now };
    }
    return leaderboardCache.data;
  };

  app.get("/leaderboard", (c) => {
    return c.json(
      getLeaderboard(),
      200,
      { "Cache-Control": "public, s-maxage=600, max-age=600" }
    );
  });

  // Complete suspicious-repos leaderboard: every scored repo below the
  // "Suspicious" trust threshold, most suspicious first (no top-N cutoff).
  // The trust filter is a full scan of the unindexed repos table, so memoize
  // it like /leaderboard, and keep it on its own route so the sidebar can
  // fetch the (potentially long) list lazily instead of on every page load.
  let suspiciousCache: { data: SuspiciousLeaderboardData; at: number } | null = null;
  const getSuspiciousLeaderboard = (): SuspiciousLeaderboardData => {
    const now = Date.now();
    if (!suspiciousCache || now - suspiciousCache.at > 10 * 60 * 1000) {
      suspiciousCache = { data: fetchSuspiciousLeaderboard(), at: now };
    }
    return suspiciousCache.data;
  };

  app.get("/leaderboard/suspicious", (c) => {
    return c.json(
      getSuspiciousLeaderboard(),
      200,
      { "Cache-Control": "public, s-maxage=600, max-age=600" }
    );
  });

  // Normalize /svg query params for CDN cache efficiency.
  // Redirects to the canonical URL so Cloudflare caches one entry per unique chart.
  app.get("/svg", async (c, next) => {
    const url = new URL(c.req.url);
    const params = url.searchParams;
    const repos = params.get("repos");
    if (!repos) {
      return await next();
    }

    // Lowercase repo names (GitHub is case-insensitive)
    const normalized = repos.split(",").map((r) => r.trim().toLowerCase()).filter(Boolean).join(",");
    if (normalized !== repos) {
      params.set("repos", normalized);
      return c.redirect(`${url.pathname}?${params.toString()}`, 301);
    }

    return await next();
  });

  // Example request link:
  // /svg?repos=star-history/star-history&type=timeline&logscale&legend=bottom-right
  app.get("/svg", async (c) => {
    const reposParam = c.req.query("repos");
    if (!reposParam) {
      return c.text("Repo name required", 400);
    }
    const identifiers = reposParam.split(",").filter(Boolean);
    if (identifiers.length > MAX_REPOS_PER_REQUEST) {
      return c.text(`Too many repos: max ${MAX_REPOS_PER_REQUEST} per request`, 400);
    }
    const repos = identifiers.map((repo) => resolveRepoName(repo) ?? repo);

    // Landscape1 card: previously returned a 1200x630 SVG with radar chart and
    // attributes, but it required live GitHub API metadata. That call has been
    // removed, so the feature is no longer available.
    const style = c.req.query("style") ?? "";
    if (style === "landscape1") {
      return c.text("OG cards are unavailable: GitHub API access has been disabled", 503);
    }
    const chartStyle = parseChartStyle(style);

    // Observe before the rendered SVG cache lookup, including cache hits and
    // repositories not yet present in our dataset. A request is only a candidate;
    // README verification is what makes it eligible for the public list.
    if (isGithubCamoUserAgent(c.req.header("User-Agent"))) {
      try {
        trustedBy.observe(repos);
      } catch (error) {
        logger.warn(`Failed to record trusted-by candidates: ${error}`);
      }
    }

    // --- Star history chart params (only relevant when style is not set) ---
    const theme = c.req.query("theme") ?? "";
    const transparent = c.req.query("transparent") ?? "";
    const typeParam = c.req.query("type") ?? "";
    const logscaleParam = c.req.query("logscale");
    const legendParam = c.req.query("legend") ?? "";
    let type: ChartMode = "Date";
    let size = c.req.query("size") ?? "";

    if (typeParam) {
      const lowerType = typeParam.toLowerCase();
      if (lowerType === "timeline") {
        type = "Timeline";
      } else if (lowerType === "date") {
        type = "Date";
      }
    } else if (c.req.query("timeline") !== undefined) {
      type = "Timeline";
    } else if (c.req.query("date") !== undefined) {
      type = "Date";
    }

    const useLogScale = logscaleParam !== undefined && logscaleParam !== "false";

    let legendPosition: "top-left" | "bottom-right" = "top-left";
    if (legendParam === "bottom-right") {
      legendPosition = "bottom-right";
    }

    if (!CHART_SIZES.includes(size)) {
      size = "laptop";
    }

    // Check rendered SVG cache before any data fetching or rendering.
    const svgCacheKey = `${repos.join(",")}|${type}|${size}|${theme}|${transparent}|${legendPosition}|${useLogScale}|${chartStyle}`;
    const cachedSvg = svgCache.get(svgCacheKey);
    if (cachedSvg) {
      recordCacheHit("svgChart");
      return c.body(cachedSvg.body, 200, cachedSvg.headers);
    }
    recordCacheMiss("svgChart");

    const repoData = [];
    const nodataRepos = [];

    for (const repo of repos) {
      const cacheData = cache.get(repo);

      if (cacheData) {
        recordCacheHit("starData");
        repoData.push({
          repo,
          starRecords: cacheData.starRecords,
          logoUrl: cacheData.logoUrl,
        });
      } else {
        recordCacheMiss("starData");
        nodataRepos.push(repo);
      }
    }

    if (nodataRepos.length > 0) {
      const { found, missing } = fetchRepoData(nodataRepos);

      if (missing.length > 0) {
        return c.text("Repo not included in the dataset yet", 404);
      }

      // Embed all logos in parallel (bounded by MAX_REPOS_PER_REQUEST)
      await Promise.all(found.map(async (d) => {
        d.logoUrl = await getBase64Image(`${d.logoUrl}&size=22`);
        cache.set(d.repo, {
          starRecords: d.starRecords,
          starAmount: d.starRecords[d.starRecords.length - 1].count,
          logoUrl: d.logoUrl,
        });
        repoData.push(d);
      }));
    }

    // Rate-limit only on the number of repos that actually yielded valuable data.
    // `repoData` contains every found repo (whether freshly fetched or from cache);
    // missing/insufficient-repo queries never reach here and so never consume quota.
    const limited = checkRateLimit(c, repoData.length);
    if (limited) return limited;

    const dom = new JSDOM(`<!DOCTYPE html><body></body>`);
    const body = dom.window.document.querySelector("body");
    const svg = dom.window.document.createElement(
      "svg"
    ) as unknown as SVGSVGElement;

    if (!dom || !body || !svg) {
      return c.text("Failed to mock dom with JSDOM", 500);
    }

    body.append(svg);
    svg.setAttribute("width", `${getChartWidthWithSize(size)}`);
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");

    try {
      const chartRenderer = chartStyle === "github" ? XYChartGithub : XYChart;
      chartRenderer(
        svg,
        {
          title: "Star History",
          xLabel: type === "Date" ? "Date" : "Timeline",
          yLabel: "GitHub Stars",
          data: convertDataToChartData(repoData, type),
          showDots: false,
          transparent: transparent.toLowerCase() === "true",
          theme: theme === "dark" ? "dark" : "light",
        },
        {
          xTickLabelType: type === "Date" ? "Date" : "Number",
          chartWidth: getChartWidthWithSize(size),
          useLogScale: useLogScale,
          legendPosition: legendPosition,
        }
      );
    } catch (error) {
      return c.text(`Failed to generate chart, ${error}`, 500);
    }

    const svgContent = fixJsdomSvgCasing(svg.outerHTML);
    const optimized = optimize(svgContent, { multipass: true }).data;
    const headers = indexHtml !== null && repos.length === 1
      ? { ...SVG_HEADERS, Link: `<${repoPageUrl(SITE_URL, repoData[0].repo)}>; rel="canonical"` }
      : SVG_HEADERS;
    svgCache.set(svgCacheKey, { body: optimized, headers });

    return c.body(optimized, 200, headers);
  });

  // Add repository-specific HTML before the generic static-file fallback.
  const repoPageHandler = createRepoPageHandler(FRONTEND_DIR, indexHtml, SITE_URL, fetchRepoSummary);
  app.get("/:owner/:repo", repoPageHandler);
  app.get("/:owner/:repo/", repoPageHandler);

  // Serve the static frontend export (Next.js "output: export"). Registered last
  // so API routes above take precedence. No external nginx / volume sharing needed:
  // the container ships the files and serves them itself.
  app.use(
    "*",
    serveStatic({
      root: FRONTEND_DIR,
      // Next.js "output: export" emits .html files. Map extensionless routes
      // (e.g. /privacy) to their .html file, since serveStatic does not. Repo
      // paths are handled above, including 404s for unavailable chart data.
      rewriteRequestPath: (requestPath) => {
        if (requestPath === "/") return "/index.html";
        if (!requestPath.includes(".")) return `${requestPath}.html`;
        return requestPath;
      },
    })
  );

  const banner = `
     _______.___________.    ___      .______          __    __   __       _______.___________.  ______   .______     ____    ____
    /       |           |   /   \\     |   _  \\        |  |  |  | |  |     /       |           | /  __  \\  |   _  \\    \\   \\  /   /
   |   (----\`---|  |----\`  /  ^  \\    |  |_)  |       |  |__|  | |  |    |   (----\`---|  |----\`|  |  |  | |  |_)  |    \\   \\/   /
    \\   \\       |  |      /  /_\\  \\   |      /        |   __   | |  |     \\   \\       |  |     |  |  |  | |      /      \\_    _/
.----)   |      |  |     /  _____  \\  |  |\\  \\----.   |  |  |  | |  | .----)   |      |  |     |  \`--'  | |  |\\  \\----.   |  |
|_______/       |__|    /__/     \\__\\ | _| \`._____|   |__|  |__| |__| |_______/       |__|      \\______/  | _| \`._____|   |__|
`;
  serve({ fetch: app.fetch, port: 8080 }, () => {
    console.log(banner);
    console.log(`  commit: ${process.env.GIT_COMMIT || "unknown"}\n`);
    logger.info("server running on port 8080");
  });
};

startServer();
