import { LRUCache } from "lru-cache";
import utils from "../shared/common/utils.js";
import type { StarRecord } from "../shared/types/chart";

/**
 * A repo star data is type of RepoStarData, and its memory costs might be 896 bytes.
 * Reference: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Data_structures
 */
interface RepoData {
  starRecords: StarRecord[];
  starAmount: number;
  logoUrl: string;
}

interface SvgChart {
  body: string;
  headers: Record<string, string>;
}

// --- Hit/miss counters ---

type CacheName = "starData" | "svgChart";

const counters: Record<CacheName, { hits: number; misses: number }> = {
  starData: { hits: 0, misses: 0 },
  svgChart: { hits: 0, misses: 0 },
};

export function recordCacheHit(name: CacheName) {
  counters[name].hits++;
}

export function recordCacheMiss(name: CacheName) {
  counters[name].misses++;
}

// --- Human-readable byte formatting ---

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(1)} ${units[i]}`;
}

function cacheStats(name: CacheName, c: LRUCache<string, RepoData> | LRUCache<string, SvgChart>) {
  const { hits, misses } = counters[name];
  const total = hits + misses;
  return {
    entries: c.size,
    memory: formatBytes(c.calculatedSize),
    hits,
    misses,
    hitRate: total > 0 ? `${((hits / total) * 100).toFixed(1)}%` : "N/A",
  };
}

export function getAllCacheStats() {
  return {
    starData: cacheStats("starData", cache),
    svgChart: cacheStats("svgChart", svgCache),
  };
}

// --- Caches ---

const TTL_24H = 1000 * 60 * 60 * 24;

const cache = new LRUCache<string, RepoData>({
  max: 10000,
  maxSize: 1024 * 1024 * 1024,
  sizeCalculation: (value: RepoData) => utils.calcBytes(value),
  ttl: TTL_24H,
  updateAgeOnGet: false,
});

// Cache for rendered chart SVGs, keyed by normalized query string.
export const svgCache = new LRUCache<string, SvgChart>({
  max: 2000,
  maxSize: 400 * 1024 * 1024,
  sizeCalculation: ({ body, headers }) => Buffer.byteLength(body) + Buffer.byteLength(headers.Link ?? ""),
  ttl: TTL_24H,
  updateAgeOnGet: false,
});

export default cache;
