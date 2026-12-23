import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("./public/", import.meta.url));
const ON_VERCEL = Boolean(process.env.VERCEL);
const CACHE_DIR = ON_VERCEL ? "/tmp/navi-cache" : fileURLToPath(new URL("./.cache/", import.meta.url));
const CACHE_FILE = join(CACHE_DIR, "depositors.json");
const ACTIVITY_FILE = join(CACHE_DIR, "activity24h.json");
const HISTORY_FILE = join(CACHE_DIR, "history.json");
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || (ON_VERCEL ? "0.0.0.0" : "127.0.0.1");
const WARM_BUDGET_MS = ON_VERCEL ? 240_000 : 0;
const MCP = "https://open-api.naviprotocol.io/api/mcp";
const API = "https://open-api.naviprotocol.io/api/navi";
const GQL = "https://graphql.mainnet.sui.io/graphql";
const EVENT_PKG = "0x1e4a13a0494d5facdbe8473e74127b838c2d446ecec0ce262e2eddafa77259cb";
const SCALE = 1e9;
const RAY = 1e27;
const SCAN_CONCURRENCY = 2;
const CACHE_TTL_MS = 30 * 60 * 1000;
const ACTIVITY_TTL_MS = 10 * 60 * 1000;
const ACTIVITY_VERSION = 2;
const HISTORY_VERSION = 2;
const REPORT_DAYS = 7;
const REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const ACTIVITY_TYPES = [
  { name: "DepositEvent", kind: "deposit" },
  { name: "WithdrawEvent", kind: "withdraw" },
  { name: "BorrowEvent", kind: "borrow" },
  { name: "RepayEvent", kind: "repay" },
];

const FAMILIES = [
  { id: "sui", label: "SUI 及相关质押凭证", symbols: ["SUI", "VSUI", "HASUI", "STSUI", "HAEDAL"] },
  { id: "stable", label: "稳定币", symbols: ["USDC", "WUSDC", "USDT", "WUSDT", "SUIUSDT", "BUCK", "AUSD", "FDUSD", "USDY", "USDSUI", "SUIUSDE"] },
  { id: "btc", label: "比特币", symbols: ["WBTC", "XBTC", "LBTC", "STBTC", "YBTC.B", "MBTC", "ENZOBTC", "HBTC"] },
  { id: "eth", label: "以太坊", symbols: ["WETH", "SUIETH"] },
  { id: "rwa", label: "实物与信用资产", symbols: ["XAUM", "XAGM", "EACRED", "EEARN", "HIGH"] },
  { id: "other", label: "其他资产", symbols: [] },
];

const BUCKETS = [
  { id: "lt10", label: "< $10", max: 10 },
  { id: "lt100", label: "$10–100", max: 100 },
  { id: "lt1k", label: "$100–1千", max: 1000 },
  { id: "lt10k", label: "$1千–1万", max: 10000 },
  { id: "lt100k", label: "$1万–10万", max: 100000 },
  { id: "gte100k", label: "≥ $10万", max: Infinity },
];

let snapshotCache = { at: 0, body: null };
let snapshotInflight = null;
let depositorCache = { updatedAt: 0, pools: {} };
let scanState = {
  status: "idle",
  startedAt: null,
  finishedAt: null,
  done: 0,
  total: 0,
  current: [],
  error: null,
};
let scanInflight = null;
let activityCache = {
  updatedAt: 0,
  windowStart: null,
  windowEnd: null,
  status: "idle",
  error: null,
  totals: null,
  pools: {},
};
let activityState = {
  status: "idle",
  startedAt: null,
  finishedAt: null,
  error: null,
};
let activityInflight = null;
let historyCache = {
  version: HISTORY_VERSION,
  updatedAt: 0,
  nextRunAt: null,
  status: "idle",
  error: null,
  days: [],
  hours: [],
};
let historyState = {
  status: "idle",
  startedAt: null,
  finishedAt: null,
  error: null,
};
let historyInflight = null;
let waitUntilFn = () => {};
let runtimeCache = null;
const GQL_CONCURRENCY = 3;
let gqlActive = 0;
const gqlWaiters = [];

function parseMcpBody(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  const parts = [];
  for (const line of trimmed.split("\n")) {
    if (line.startsWith("data:")) parts.push(line.slice(5).trim());
  }
  return JSON.parse(parts.join("\n"));
}

async function mcpCall(name, args = {}) {
  const response = await fetch(MCP, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (!response.ok) throw new Error(`MCP ${name} HTTP ${response.status}`);
  const payload = parseMcpBody(await response.text());
  if (payload.error) throw new Error(payload.error.message || `MCP ${name} failed`);
  const text = (payload.result?.content || []).map((part) => part.text || "").join("");
  if (payload.result?.isError) throw new Error(text || `MCP ${name} error`);
  return text;
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} HTTP ${response.status}`);
  return response.json();
}

async function gqlOnce(query, variables) {
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await fetch(GQL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (response.status === 429 || response.status >= 500) {
      lastError = new Error(`Sui GraphQL HTTP ${response.status}`);
      await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
      continue;
    }
    if (!response.ok) throw new Error(`Sui GraphQL HTTP ${response.status}`);
    const payload = await response.json();
    if (payload.errors?.length) throw new Error(payload.errors[0].message);
    return payload.data;
  }
  throw lastError || new Error("Sui GraphQL retry exhausted");
}

async function gql(query, variables) {
  if (gqlActive >= GQL_CONCURRENCY) {
    await new Promise((resolve) => gqlWaiters.push(resolve));
  }
  gqlActive += 1;
  try {
    return await gqlOnce(query, variables);
  } finally {
    gqlActive -= 1;
    const next = gqlWaiters.shift();
    if (next) next();
  }
}

function rayRatio(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return number > 10 ? number / RAY : number;
}

function num(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function familyOf(symbol) {
  const key = String(symbol || "").toUpperCase();
  return FAMILIES.find((family) => family.symbols.includes(key))?.id || "other";
}

function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(",");
  return lines.slice(1).map((line) => {
    const cells = line.split(",");
    const row = {};
    headers.forEach((header, index) => {
      row[header] = cells[index] ?? "";
    });
    return row;
  });
}

function money(value) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: value >= 10000 ? "compact" : "standard",
    maximumFractionDigits: value >= 10000 ? 2 : 0,
  }).format(value || 0);
}

function compact(value) {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value || 0);
}

function pct(value) {
  return `${((value || 0) * 100).toFixed(1)}%`;
}

function shortAddr(address) {
  const value = String(address || "");
  return value.length > 12 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
}

async function readDiskJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

async function readShared(key) {
  if (!runtimeCache) return null;
  try {
    return await runtimeCache.get(key);
  } catch (error) {
    console.error("runtime cache get failed", key, error);
    return null;
  }
}

async function writeShared(key, value, ttl) {
  if (!runtimeCache) return;
  try {
    await runtimeCache.set(key, value, { ttl, tags: ["navi-desk"], name: key });
  } catch (error) {
    console.error("runtime cache set failed", key, error);
  }
}

function mergeDepositorCaches(candidates) {
  const merged = { updatedAt: 0, pools: {} };
  for (const candidate of candidates) {
    if (!candidate?.pools) continue;
    merged.updatedAt = Math.max(merged.updatedAt, candidate.updatedAt || 0);
    for (const [id, pool] of Object.entries(candidate.pools)) {
      const previous = merged.pools[id];
      if (!previous || String(pool?.scannedAt || "") >= String(previous.scannedAt || "")) {
        merged.pools[id] = pool;
      }
    }
  }
  return merged;
}

function newestReady(candidates, isReady) {
  return candidates
    .filter((item) => item && isReady(item))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
}

async function loadDepositorCache() {
  const merged = mergeDepositorCaches([
    depositorCache,
    await readDiskJson(CACHE_FILE),
    await readShared("depositors-v2"),
  ]);
  if (Object.keys(merged.pools).length || !Object.keys(depositorCache.pools || {}).length) {
    depositorCache = merged;
  }
}

async function saveDepositorCache() {
  await mkdir(CACHE_DIR, { recursive: true });
  depositorCache.updatedAt = Date.now();
  await writeFile(CACHE_FILE, JSON.stringify(depositorCache));
  await writeShared("depositors-v2", depositorCache, 6 * 60 * 60);
}

async function loadActivityCache() {
  const chosen = newestReady(
    [activityCache, await readDiskJson(ACTIVITY_FILE), await readShared("activity-v2")],
    (item) => item?.pools && item?.totals,
  );
  if (chosen) {
    activityCache = chosen;
    activityState = {
      status: chosen.status || "ready",
      startedAt: chosen.startedAt || null,
      finishedAt: chosen.finishedAt || null,
      error: chosen.error || null,
    };
    return;
  }
  if (activityCache.totals) return;
  activityCache = {
    updatedAt: 0,
    windowStart: null,
    windowEnd: null,
    status: "idle",
    error: null,
    totals: null,
    pools: {},
  };
}

async function saveActivityCache() {
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(ACTIVITY_FILE, JSON.stringify(activityCache));
  await writeShared("activity-v2", activityCache, 2 * 60 * 60);
}

async function loadHistoryCache() {
  const chosen = newestReady(
    [historyCache, await readDiskJson(HISTORY_FILE), await readShared("history-v2")],
    (item) => item?.version === HISTORY_VERSION && Array.isArray(item.days) && item.days.length,
  );
  if (chosen) {
    historyCache = chosen;
    historyState = {
      status: chosen.status || "ready",
      startedAt: chosen.startedAt || null,
      finishedAt: chosen.finishedAt || null,
      error: chosen.error || null,
    };
    return;
  }
  if ((historyCache.days || []).length) return;
  historyCache = {
    version: HISTORY_VERSION,
    updatedAt: 0,
    nextRunAt: null,
    status: "idle",
    error: null,
    days: [],
    hours: [],
  };
}

async function saveHistoryCache() {
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(HISTORY_FILE, JSON.stringify(historyCache));
  await writeShared("history-v2", historyCache, 36 * 60 * 60);
}

function utcDateKey(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

function utcHourKey(ts) {
  return new Date(ts).toISOString().slice(0, 13);
}

function emptyDay(date) {
  return {
    date,
    dau: 0,
    depositUsers: 0,
    withdrawUsers: 0,
    depositEvents: 0,
    withdrawEvents: 0,
    depositUsd: 0,
    withdrawUsd: 0,
    netDepositUsd: 0,
    supplyUsd: null,
    borrowUsd: null,
    suppliers: null,
    currentSuppliers: null,
  };
}

async function fetchMarketPools(market) {
  const payload = await fetchJson(`${API}/pools?market=${encodeURIComponent(market.key)}`);
  return (payload.data || []).map((pool) => ({
    ...pool,
    market: pool.market || market.key,
    marketName: market.name,
    marketId: market.id,
  }));
}

async function fetchMarketStorage(marketKey) {
  const payload = await fetchJson(`${API}/config?market=${encodeURIComponent(marketKey)}`);
  const storageId = payload.data?.storage;
  if (!storageId) throw new Error(`missing storage for ${marketKey}`);
  const data = await gql(
    `query ($id: SuiAddress!) {
      object(address: $id) {
        asMoveObject { contents { json } }
      }
    }`,
    { id: storageId },
  );
  const json = data.object?.asMoveObject?.contents?.json;
  if (!json) throw new Error(`storage object missing for ${marketKey}`);
  return {
    storageId,
    reserveParentId: json.reserves?.id,
    uniqueUsers: num(json.user_info?.size),
    paused: Boolean(json.paused),
  };
}

async function fetchReservesByIds(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  const byAddress = new Map();
  for (let i = 0; i < unique.length; i += 20) {
    const keys = unique.slice(i, i + 20).map((address) => ({ address }));
    const data = await gql(
      `query ($keys: [ObjectKey!]!) {
        multiGetObjects(keys: $keys) {
          address
          asMoveObject { contents { json } }
        }
      }`,
      { keys },
    );
    for (const node of data.multiGetObjects || []) {
      const value = node?.asMoveObject?.contents?.json?.value || node?.asMoveObject?.contents?.json;
      if (node?.address && value) byAddress.set(node.address, value);
    }
  }
  return byAddress;
}

async function fetchReservesByParent(parentId) {
  const byId = new Map();
  let cursor = null;
  do {
    const data = await gql(
      `query ($id: SuiAddress!, $cursor: String) {
        address(address: $id) {
          dynamicFields(first: 50, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              name { json }
              value {
                ... on MoveValue { json }
                ... on MoveObject { contents { json } }
              }
            }
          }
        }
      }`,
      { id: parentId, cursor },
    );
    const page = data.address?.dynamicFields;
    for (const node of page?.nodes || []) {
      const value = node.value?.json?.value || node.value?.json || node.value?.contents?.json;
      if (value && value.id != null) byId.set(Number(value.id), value);
    }
    cursor = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return byId;
}

function reserveView(chainPool) {
  if (!chainPool) return null;
  return {
    suppliers: num(chainPool.supply_balance?.user_state?.size),
    borrowers: num(chainPool.borrow_balance?.user_state?.size),
    supplyTable: chainPool.supply_balance?.user_state?.id || "",
    borrowTable: chainPool.borrow_balance?.user_state?.id || "",
    reserveObject: chainPool.reserveObject || "",
  };
}

function emptyBuckets() {
  return BUCKETS.map((bucket) => ({ id: bucket.id, label: bucket.label, count: 0, usd: 0 }));
}

function bucketFor(usd) {
  return BUCKETS.find((bucket) => usd < bucket.max) || BUCKETS[BUCKETS.length - 1];
}

async function scanTable(tableId, indexRay, price) {
  const holders = [];
  let registered = 0;
  let zero = 0;
  let cursor = null;
  if (!tableId) {
    return summarizeHolders(holders, registered, zero);
  }
  do {
    const data = await gql(
      `query ($id: SuiAddress!, $cursor: String) {
        address(address: $id) {
          dynamicFields(first: 50, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              name { json }
              value { ... on MoveValue { json } }
            }
          }
        }
      }`,
      { id: tableId, cursor },
    );
    const page = data.address?.dynamicFields;
    for (const node of page?.nodes || []) {
      registered += 1;
      const scaled = Number(node.value?.json || 0);
      if (!(scaled > 0)) {
        zero += 1;
        continue;
      }
      const tokens = (scaled / SCALE) * (indexRay / RAY);
      const usd = tokens * price;
      holders.push({
        address: String(node.name?.json || ""),
        tokens,
        usd,
      });
    }
    cursor = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return summarizeHolders(holders, registered, zero);
}

function summarizeHolders(holders, registered, zero) {
  holders.sort((a, b) => b.usd - a.usd);
  const current = holders.length;
  const usd = holders.reduce((sum, row) => sum + row.usd, 0);
  const tokens = holders.reduce((sum, row) => sum + row.tokens, 0);
  const top = holders.slice(0, 12).map((row) => ({
    address: row.address,
    short: shortAddr(row.address),
    tokens: row.tokens,
    usd: row.usd,
    share: usd > 0 ? row.usd / usd : 0,
  }));
  const top1 = holders[0]?.usd || 0;
  const top10 = holders.slice(0, 10).reduce((sum, row) => sum + row.usd, 0);
  const top50 = holders.slice(0, 50).reduce((sum, row) => sum + row.usd, 0);
  const hhi = usd > 0 ? holders.reduce((sum, row) => sum + (row.usd / usd) ** 2, 0) : 0;
  const buckets = emptyBuckets();
  for (const row of holders) {
    const bucket = buckets.find((item) => item.id === bucketFor(row.usd).id);
    bucket.count += 1;
    bucket.usd += row.usd;
  }
  const median = current ? holders[Math.floor(current / 2)].usd : 0;
  const mean = current ? usd / current : 0;
  return {
    registered,
    current,
    zero,
    tokens,
    usd,
    meanUsd: mean,
    medianUsd: median,
    top1Share: usd > 0 ? top1 / usd : 0,
    top10Share: usd > 0 ? top10 / usd : 0,
    top50Share: usd > 0 ? top50 / usd : 0,
    hhi,
    buckets,
    top,
  };
}

function emptyActivity() {
  return {
    users: 0,
    depositUsers: 0,
    withdrawUsers: 0,
    borrowUsers: 0,
    repayUsers: 0,
    depositEvents: 0,
    withdrawEvents: 0,
    borrowEvents: 0,
    repayEvents: 0,
    depositUsd: 0,
    withdrawUsd: 0,
    borrowUsd: 0,
    repayUsd: 0,
    netDepositUsd: 0,
  };
}

function activityReadyNow() {
  return (
    activityCache.version === ACTIVITY_VERSION &&
    Boolean(activityCache.totals) &&
    Date.now() - (activityCache.updatedAt || 0) < ACTIVITY_TTL_MS * 2
  );
}

function attachDepositors(pool) {
  const scanned = depositorCache.pools[pool.uniqueId];
  const activityReady = activityReadyNow();
  const activity = activityReady ? activityCache.pools[pool.uniqueId] || emptyActivity() : null;
  const whale = scanned?.supply?.top?.[0] || null;
  const base = {
    ...pool,
    activityScan: activityReady ? "ready" : activityState.status === "running" ? "running" : "pending",
    users24h: activity?.users ?? null,
    depositUsers24h: activity?.depositUsers ?? null,
    withdrawUsers24h: activity?.withdrawUsers ?? null,
    depositEvents24h: activity?.depositEvents ?? null,
    withdrawEvents24h: activity?.withdrawEvents ?? null,
    depositUsd24h: activity?.depositUsd ?? null,
    withdrawUsd24h: activity?.withdrawUsd ?? null,
    netDepositUsd24h: activity?.netDepositUsd ?? null,
    activity24h: activity,
  };
  if (!scanned) {
    return {
      ...base,
      depositorScan: "pending",
      whaleUsd: null,
      whaleShare: null,
      whaleAddress: null,
      top10Share: null,
    };
  }
  return {
    ...base,
    depositorScan: "ready",
    currentSuppliers: scanned.supply.current,
    currentBorrowers: scanned.borrow.current,
    zeroSuppliers: scanned.supply.zero,
    zeroBorrowers: scanned.borrow.zero,
    usdPerCurrentSupplier: scanned.supply.current > 0 ? pool.supplyUsd / scanned.supply.current : 0,
    whaleUsd: whale?.usd || 0,
    whaleShare: scanned.supply.top1Share || 0,
    whaleAddress: whale?.short || "",
    top10Share: scanned.supply.top10Share || 0,
    supplyDepositors: scanned.supply,
    borrowDepositors: scanned.borrow,
    scannedAt: scanned.scannedAt,
  };
}

function buildNarrative(pools, totals, markets) {
  const rankedUsers = [...pools].sort((a, b) => b.suppliers - a.suppliers);
  const rankedCapital = [...pools].sort((a, b) => b.supplyUsd - a.supplyUsd);
  const rankedData = [...pools].sort((a, b) => b.dataVolume - a.dataVolume);
  const topUsers = rankedUsers[0];
  const topCapital = rankedCapital[0];
  const topData = rankedData[0];
  const top5Capital = rankedCapital.slice(0, 5).reduce((sum, pool) => sum + pool.supplyUsd, 0);
  const scanned = pools.filter((pool) => pool.depositorScan === "ready");
  const lines = [];
  if (topCapital && topUsers && topData) {
    lines.push(
      `${topCapital.marketName} 的 ${topCapital.symbol} 锁着最多存款，约 ${money(topCapital.supplyUsd)}，占全部存款的 ${pct(topCapital.supplyShare)}。登记存款地址最多的是 ${topUsers.marketName} 的 ${topUsers.symbol}，有 ${compact(topUsers.suppliers)} 个地址。链上用户表数据量最大的也是 ${topData.marketName} 的 ${topData.symbol}，供给表加借款表共 ${compact(topData.dataVolume)} 条记录。`,
    );
  }
  lines.push(
    `已接入 ${markets.length} 个借贷市场、${pools.length} 个池。存款价值前五的池子合计 ${money(top5Capital)}，占全部存款 ${pct(totals.supplyUsd ? top5Capital / totals.supplyUsd : 0)}。`,
  );
  if (scanned.length) {
    const current = scanned.reduce((sum, pool) => sum + (pool.currentSuppliers || 0), 0);
    const registered = scanned.reduce((sum, pool) => sum + pool.suppliers, 0);
    const heaviest = [...scanned].filter((pool) => (pool.currentSuppliers || 0) > 0).sort((a, b) => (b.whaleShare || 0) - (a.whaleShare || 0))[0];
    const largestWhale = [...scanned].sort((a, b) => (b.whaleUsd || 0) - (a.whaleUsd || 0))[0];
    lines.push(
      `已完成存款者扫描的 ${scanned.length} 个池里，登记地址 ${compact(registered)} 个，当前余额大于 0 的存款者 ${compact(current)} 个。合约在余额归零后仍保留地址，所以登记数高于当前存款者。`,
    );
    if (heaviest) {
      lines.push(
        `当前存款最集中的已扫描池是 ${heaviest.marketName} 的 ${heaviest.symbol}，最大单一地址存了 ${money(heaviest.whaleUsd)}，占该池当前存款的 ${pct(heaviest.whaleShare)}，前十地址占 ${pct(heaviest.top10Share)}。`,
      );
    }
    if (largestWhale && largestWhale.uniqueId !== heaviest?.uniqueId) {
      lines.push(
        `存款体量最大的单一地址在 ${largestWhale.marketName} 的 ${largestWhale.symbol}，约 ${money(largestWhale.whaleUsd)}，占该池 ${pct(largestWhale.whaleShare)}。`,
      );
    }
  } else {
    lines.push("存款者余额扫描正在后台进行。页面先展示每个池的登记地址和用户表数据量，扫描完成后会补上当前存款者、持仓分布和集中度。");
  }
  if (totals.activityReady) {
    const busiest = [...pools].sort((a, b) => (b.users24h || 0) - (a.users24h || 0))[0];
    lines.push(
      `过去 24 小时链上有 ${compact(totals.users24h)} 个地址发生过存、取、借或还。存款事件 ${compact(totals.depositEvents24h)} 笔，涉及 ${compact(totals.depositUsers24h)} 个地址。${busiest ? `${busiest.marketName} 的 ${busiest.symbol} 最活跃，${compact(busiest.users24h)} 个地址动过这个池。` : ""}`,
    );
  } else {
    lines.push("过去 24 小时的分池用户正在从主网 Deposit / Withdraw / Borrow / Repay 事件回放。完成后每个池会显示活跃地址数和存取款金额。");
  }
  lines.push(
    `各池登记地址相加是 ${compact(totals.suppliers)} 个存款记录和 ${compact(totals.borrowers)} 个借款记录。同一个人进过多个池会被重复计算。开放 API 另报协议级 userAmount ${compact(totals.apiUsers)}、interactionUserAmount ${compact(totals.apiActiveUsers)}，这两项和链上分池表不是同一套计数。`,
  );
  return lines;
}

async function reloadCachesIfIdle() {
  if (!ON_VERCEL) return;
  await loadDepositorCache();
  if (!activityInflight) await loadActivityCache();
  if (!historyInflight) await loadHistoryCache();
}

function pendingJobs() {
  return [activityInflight, historyInflight, scanInflight].filter(Boolean);
}

function keepAlive() {
  const pending = pendingJobs();
  if (!pending.length) return;
  try {
    waitUntilFn(Promise.allSettled(pending));
  } catch (error) {
    console.error("waitUntil failed", error);
  }
}

function deskComplete() {
  const scanDone = scanState.total > 0 && scanState.done >= scanState.total && scanState.status !== "running";
  return Boolean(
    activityReadyNow() &&
    historyState.status === "ready" &&
    (historyCache.days || []).length &&
    scanDone,
  );
}

async function warmJobs(budgetMs) {
  const started = Date.now();
  while (Date.now() - started < budgetMs) {
    if (snapshotCache.body) {
      queueActivity(snapshotCache.body.pools);
      queueHistory(snapshotCache.body);
      queueScan(snapshotCache.body.pools);
    }
    keepAlive();
    if (deskComplete()) return;
    const pending = pendingJobs();
    await Promise.race([
      pending.length ? Promise.allSettled(pending) : Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  }
}

async function loadSnapshot() {
  await reloadCachesIfIdle();
  const now = Date.now();
  if (snapshotCache.body && now - snapshotCache.at < 45_000) {
    queueScan(snapshotCache.body.pools);
    queueActivity(snapshotCache.body.pools);
    queueHistory(snapshotCache.body);
    keepAlive();
    return decorateSnapshot(snapshotCache.body);
  }
  if (snapshotInflight) return snapshotInflight.then(decorateSnapshot);
  snapshotInflight = buildSnapshot()
    .then((body) => {
      snapshotCache = { at: Date.now(), body };
      return body;
    })
    .finally(() => {
      snapshotInflight = null;
    });
  return snapshotInflight.then((body) => {
    keepAlive();
    return decorateSnapshot(body);
  });
}

function decorateSnapshot(body) {
  const pools = body.pools.map(attachDepositors);
  const scannedPools = pools.filter((pool) => pool.depositorScan === "ready").length;
  const currentSuppliers = pools.reduce((sum, pool) => sum + (pool.currentSuppliers || 0), 0);
  const currentBorrowers = pools.reduce((sum, pool) => sum + (pool.currentBorrowers || 0), 0);
  const activityReady = activityReadyNow();
  const totals = {
    ...body.totals,
    scannedPools,
    currentSuppliers,
    currentBorrowers,
    activityReady,
    users24h: activityReady ? activityCache.totals.users : null,
    depositUsers24h: activityReady ? activityCache.totals.depositUsers : null,
    withdrawUsers24h: activityReady ? activityCache.totals.withdrawUsers : null,
    depositEvents24h: activityReady ? activityCache.totals.depositEvents : null,
    withdrawEvents24h: activityReady ? activityCache.totals.withdrawEvents : null,
    depositUsd24h: activityReady ? activityCache.totals.depositUsd : null,
    withdrawUsd24h: activityReady ? activityCache.totals.withdrawUsd : null,
    netDepositUsd24h: activityReady ? activityCache.totals.netDepositUsd : null,
  };
  return {
    ...body,
    pools,
    totals,
    scan: { ...scanState },
    activity: {
      ...activityState,
      updatedAt: activityCache.updatedAt || null,
      windowStart: activityCache.windowStart,
      windowEnd: activityCache.windowEnd,
    },
    report: {
      ...historyState,
      updatedAt: historyCache.updatedAt || null,
      nextRunAt: historyCache.nextRunAt || null,
      daysWanted: REPORT_DAYS,
      days: historyCache.days || [],
      hours: historyCache.hours || [],
    },
    narrative: buildNarrative(pools, totals, body.markets),
  };
}

async function buildSnapshot() {
  const [marketsPayload, statsText, summaryText, vaultText, mcpPoolsText] = await Promise.all([
    fetchJson(`${API}/markets`),
    mcpCall("navi_get_protocol_stats"),
    mcpCall("volo_get_vault_system_summary"),
    mcpCall("volo_get_vaults"),
    mcpCall("navi_get_pools"),
  ]);
  const markets = marketsPayload.data?.markets || [];
  const poolGroups = await Promise.all(markets.map((market) => fetchMarketPools(market)));
  const reserves = poolGroups.flat();
  const storages = await Promise.all(markets.map(async (market) => [market.key, await fetchMarketStorage(market.key)]));
  const storageByMarket = new Map(storages);

  const reserveIds = reserves.map((pool) => pool.contract?.reserveId).filter(Boolean);
  const reservesByAddress = await fetchReservesByIds(reserveIds);

  const missingMarkets = [...new Set(reserves.filter((pool) => !pool.contract?.reserveId).map((pool) => pool.market))];
  const reservesByMarketId = new Map();
  for (const marketKey of missingMarkets) {
    const parentId = storageByMarket.get(marketKey)?.reserveParentId;
    if (!parentId) continue;
    reservesByMarketId.set(marketKey, await fetchReservesByParent(parentId));
  }

  const stats = JSON.parse(statsText);
  const summary = JSON.parse(summaryText);
  let mcpPoolCount = 0;
  try {
    const parsed = JSON.parse(mcpPoolsText);
    mcpPoolCount = Array.isArray(parsed) ? parsed.length : Array.isArray(parsed?.data) ? parsed.data.length : 0;
  } catch {
    mcpPoolCount = 0;
  }
  const vaults = parseCsv(vaultText).map((row) => ({
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    status: row.status,
    risk: row.riskLevel,
    apr: num(row.instantAPR),
    apy7d: num(row.apy7d),
    apy30d: num(row.apy30d),
    staked: num(row.totalStaked),
    stakedUsd: num(row.totalStakedUsd),
    cap: num(row.stakeCapAmount),
    price: num(row.coinPrice),
  }));

  const pools = reserves.map((pool) => {
    const chainPool =
      (pool.contract?.reserveId && reservesByAddress.get(pool.contract.reserveId)) ||
      reservesByMarketId.get(pool.market)?.get(pool.id) ||
      null;
    const view = reserveView(chainPool);
    const price = num(pool.token?.price);
    const supplyIndex = rayRatio(pool.currentSupplyIndex) || 1;
    const borrowIndex = rayRatio(pool.currentBorrowIndex) || 1;
    const supplyTokens = num(pool.totalSupplyAmount) / SCALE;
    const borrowTokens = num(pool.borrowedAmount) / SCALE;
    const supplyUsd = supplyTokens * price;
    const borrowUsd = borrowTokens * price;
    const suppliers = view?.suppliers || 0;
    const borrowers = view?.borrowers || 0;
    const supplyApy = pool.supplyIncentiveApyInfo || {};
    const uniqueId = pool.uniqueId || `${pool.market}-${pool.id}`;
    return {
      uniqueId,
      id: pool.id,
      symbol: pool.token?.symbol || `reserve-${pool.id}`,
      coinType: pool.suiCoinType,
      logo: pool.token?.logoUri || "",
      market: pool.market || "main",
      marketId: pool.marketId ?? null,
      marketName: pool.marketName || pool.market,
      status: pool.status || (pool.isDeprecated ? "deprecated" : "active"),
      price,
      decimals: num(pool.token?.decimals) || 9,
      oracleValid: Boolean(pool.oracle?.valid),
      supplyIndex,
      borrowIndex,
      supplyTokens,
      borrowTokens,
      supplyUsd,
      borrowUsd,
      utilization: supplyUsd > 0 ? borrowUsd / supplyUsd : 0,
      suppliers,
      borrowers,
      dataVolume: suppliers + borrowers,
      usdPerSupplier: suppliers > 0 ? supplyUsd / suppliers : 0,
      usdPerBorrower: borrowers > 0 ? borrowUsd / borrowers : 0,
      borrowerPerSupplier: suppliers > 0 ? borrowers / suppliers : 0,
      supplyApy: num(supplyApy.apy),
      supplyParts: {
        vault: num(supplyApy.vaultApr),
        boosted: num(supplyApy.boostedApr),
        staking: num(supplyApy.stakingYieldApy),
        treasury: num(supplyApy.treasuryApy),
        underlying: num(supplyApy.underlyingApy),
        volo: num(supplyApy.voloApy),
      },
      borrowApy: num(pool.borrowIncentiveApyInfo?.apy) || (rayRatio(pool.currentBorrowRate) || 0) * 100,
      ltv: pool.ltvValue ?? rayRatio(pool.ltv),
      liquidationThreshold: rayRatio(pool.liquidationFactor?.threshold),
      isolated: Boolean(pool.isIsolated),
      reserveId: pool.contract?.reserveId || "",
      supplyTable: view?.supplyTable || "",
      borrowTable: view?.borrowTable || "",
      family: familyOf(pool.token?.symbol),
      updatedAt: num(pool.lastUpdateTimestamp),
    };
  });

  const supplyUsd = pools.reduce((sum, pool) => sum + pool.supplyUsd, 0);
  const borrowUsd = pools.reduce((sum, pool) => sum + pool.borrowUsd, 0);
  const suppliers = pools.reduce((sum, pool) => sum + pool.suppliers, 0);
  const borrowers = pools.reduce((sum, pool) => sum + pool.borrowers, 0);
  const dataVolume = pools.reduce((sum, pool) => sum + pool.dataVolume, 0);
  for (const pool of pools) {
    pool.supplyShare = supplyUsd > 0 ? pool.supplyUsd / supplyUsd : 0;
    pool.borrowShare = borrowUsd > 0 ? pool.borrowUsd / borrowUsd : 0;
    pool.supplierShare = suppliers > 0 ? pool.suppliers / suppliers : 0;
    pool.borrowerShare = borrowers > 0 ? pool.borrowers / borrowers : 0;
    pool.dataShare = dataVolume > 0 ? pool.dataVolume / dataVolume : 0;
  }

  const families = FAMILIES.map((family) => {
    const members = pools.filter((pool) => pool.family === family.id);
    const familySupply = members.reduce((sum, pool) => sum + pool.supplyUsd, 0);
    const familyBorrow = members.reduce((sum, pool) => sum + pool.borrowUsd, 0);
    return {
      id: family.id,
      label: family.label,
      pools: members.length,
      supplyUsd: familySupply,
      borrowUsd: familyBorrow,
      suppliers: members.reduce((sum, pool) => sum + pool.suppliers, 0),
      borrowers: members.reduce((sum, pool) => sum + pool.borrowers, 0),
      dataVolume: members.reduce((sum, pool) => sum + pool.dataVolume, 0),
      supplyShare: supplyUsd > 0 ? familySupply / supplyUsd : 0,
    };
  }).filter((family) => family.pools > 0);

  const marketRows = markets.map((market) => {
    const members = pools.filter((pool) => pool.market === market.key);
    const storage = storageByMarket.get(market.key);
    const marketSupply = members.reduce((sum, pool) => sum + pool.supplyUsd, 0);
    return {
      key: market.key,
      name: market.name,
      paused: Boolean(market.paused || storage?.paused),
      pools: members.length,
      uniqueUsers: storage?.uniqueUsers || 0,
      supplyUsd: marketSupply,
      borrowUsd: members.reduce((sum, pool) => sum + pool.borrowUsd, 0),
      suppliers: members.reduce((sum, pool) => sum + pool.suppliers, 0),
      borrowers: members.reduce((sum, pool) => sum + pool.borrowers, 0),
      dataVolume: members.reduce((sum, pool) => sum + pool.dataVolume, 0),
      supplyShare: supplyUsd > 0 ? marketSupply / supplyUsd : 0,
    };
  });

  const hhi = pools.reduce((sum, pool) => sum + pool.supplyShare ** 2, 0);
  const totals = {
    supplyUsd,
    borrowUsd,
    utilization: supplyUsd > 0 ? borrowUsd / supplyUsd : 0,
    suppliers,
    borrowers,
    dataVolume,
    pools: pools.length,
    markets: markets.length,
    activePools: pools.filter((pool) => pool.status === "active").length,
    apiTvl: num(stats.tvl),
    apiBorrow: num(stats.totalBorrowUsd),
    apiUtilization: num(stats.averageUtilization),
    apiUsers: num(stats.userAmount),
    apiActiveUsers: num(stats.interactionUserAmount),
    maxApy: num(stats.maxApy),
    voloTvl: num(summary.vaultsTvl ?? summary.totalTvl ?? summary.tvl),
    voloRevenue: num(summary.revenuesUsd ?? summary.totalRevenue ?? summary.revenue),
    mcpPoolCount,
    hhi,
    top5Share: [...pools].sort((a, b) => b.supplyUsd - a.supplyUsd).slice(0, 5).reduce((sum, pool) => sum + pool.supplyShare, 0),
  };

  const body = {
    fetchedAt: new Date().toISOString(),
    sources: {
      mcp: MCP,
      pools: `${API}/pools`,
      markets: `${API}/markets`,
      chain: "Sui mainnet GraphQL · ReserveData.user_state",
      events: `Sui mainnet GraphQL · ${EVENT_PKG}::event`,
    },
    totals,
    families,
    markets: marketRows,
    pools: pools.sort((a, b) => b.supplyUsd - a.supplyUsd),
    vaults: vaults.sort((a, b) => b.stakedUsd - a.stakedUsd),
  };
  queueScan(body.pools);
  queueActivity(body.pools);
  queueHistory(body);
  return body;
}

function queueActivity(pools) {
  const fresh =
    activityCache.version === ACTIVITY_VERSION &&
    activityCache.status === "ready" &&
    activityCache.totals &&
    Date.now() - (activityCache.updatedAt || 0) < ACTIVITY_TTL_MS;
  if (fresh) {
    activityState = {
      status: "ready",
      startedAt: activityCache.startedAt || activityState.startedAt,
      finishedAt: activityCache.finishedAt || activityState.finishedAt,
      error: null,
    };
    return;
  }
  if (activityInflight) return;
  activityInflight = runActivity(pools).finally(() => {
    activityInflight = null;
  });
}

function poolLookup(pools) {
  const byMarketReserve = new Map();
  for (const pool of pools) {
    byMarketReserve.set(`${pool.marketId}:${pool.id}`, pool);
  }
  return byMarketReserve;
}

async function pageRecentEvents(typeName, cutoffMs, maxPages = 120) {
  const nodes = [];
  let before = null;
  const query = `query ($filter: EventFilter, $last: Int, $before: String) {
    events(last: $last, before: $before, filter: $filter) {
      pageInfo { hasPreviousPage startCursor }
      nodes { timestamp sender { address } contents { json } }
    }
  }`;
  for (let page = 0; page < maxPages; page += 1) {
    const data = await gql(query, {
      filter: { type: `${EVENT_PKG}::event::${typeName}` },
      last: 50,
      before,
    });
    const conn = data.events;
    const batch = conn?.nodes || [];
    if (!batch.length) break;
    let hitOld = false;
    for (const node of batch) {
      const ts = Date.parse(node.timestamp);
      if (!Number.isFinite(ts) || ts < cutoffMs) {
        hitOld = true;
        continue;
      }
      nodes.push(node);
    }
    if (hitOld || !conn.pageInfo?.hasPreviousPage) break;
    before = conn.pageInfo.startCursor;
  }
  return nodes;
}

async function runActivity(pools) {
  activityState = {
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  };
  activityCache.status = "running";
  const windowEnd = Date.now();
  const windowStart = windowEnd - 24 * 60 * 60 * 1000;
  const lookup = poolLookup(pools);
  const poolStats = new Map();
  const protocolUsers = new Set();
  const protocolDepositUsers = new Set();
  const protocolWithdrawUsers = new Set();
  const totals = emptyActivity();

  const ensure = (uniqueId) => {
    if (!poolStats.has(uniqueId)) {
      poolStats.set(uniqueId, {
        ...emptyActivity(),
        usersSet: new Set(),
        depositUsersSet: new Set(),
        withdrawUsersSet: new Set(),
        borrowUsersSet: new Set(),
        repayUsersSet: new Set(),
      });
    }
    return poolStats.get(uniqueId);
  };

  try {
    for (const eventType of ACTIVITY_TYPES) {
      const nodes = await pageRecentEvents(eventType.name, windowStart);
      for (const node of nodes) {
        const json = node.contents?.json || {};
        const pool = lookup.get(`${json.market_id}:${json.reserve}`);
        if (!pool) continue;
        const sender = String(json.sender || node.sender?.address || "");
        if (!sender) continue;
        const stats = ensure(pool.uniqueId);
        const decimals = Number.isFinite(pool.decimals) ? pool.decimals : 9;
        const usd = (num(json.amount) / 10 ** decimals) * pool.price;
        stats.usersSet.add(sender);
        protocolUsers.add(sender);
        if (eventType.kind === "deposit") {
          stats.depositEvents += 1;
          stats.depositUsd += usd;
          stats.depositUsersSet.add(sender);
          protocolDepositUsers.add(sender);
          totals.depositEvents += 1;
          totals.depositUsd += usd;
        } else if (eventType.kind === "withdraw") {
          stats.withdrawEvents += 1;
          stats.withdrawUsd += usd;
          stats.withdrawUsersSet.add(sender);
          protocolWithdrawUsers.add(sender);
          totals.withdrawEvents += 1;
          totals.withdrawUsd += usd;
        } else if (eventType.kind === "borrow") {
          stats.borrowEvents += 1;
          stats.borrowUsd += usd;
          stats.borrowUsersSet.add(sender);
          totals.borrowEvents += 1;
          totals.borrowUsd += usd;
        } else if (eventType.kind === "repay") {
          stats.repayEvents += 1;
          stats.repayUsd += usd;
          stats.repayUsersSet.add(sender);
          totals.repayEvents += 1;
          totals.repayUsd += usd;
        }
      }
    }

    const packed = {};
    for (const pool of pools) {
      const stats = poolStats.get(pool.uniqueId);
      packed[pool.uniqueId] = stats
        ? {
            users: stats.usersSet.size,
            depositUsers: stats.depositUsersSet.size,
            withdrawUsers: stats.withdrawUsersSet.size,
            borrowUsers: stats.borrowUsersSet.size,
            repayUsers: stats.repayUsersSet.size,
            depositEvents: stats.depositEvents,
            withdrawEvents: stats.withdrawEvents,
            borrowEvents: stats.borrowEvents,
            repayEvents: stats.repayEvents,
            depositUsd: stats.depositUsd,
            withdrawUsd: stats.withdrawUsd,
            borrowUsd: stats.borrowUsd,
            repayUsd: stats.repayUsd,
            netDepositUsd: stats.depositUsd - stats.withdrawUsd,
          }
        : emptyActivity();
    }

    activityCache = {
      version: ACTIVITY_VERSION,
      updatedAt: Date.now(),
      startedAt: activityState.startedAt,
      finishedAt: new Date().toISOString(),
      windowStart: new Date(windowStart).toISOString(),
      windowEnd: new Date(windowEnd).toISOString(),
      status: "ready",
      error: null,
      totals: {
        ...totals,
        users: protocolUsers.size,
        depositUsers: protocolDepositUsers.size,
        withdrawUsers: protocolWithdrawUsers.size,
        netDepositUsd: totals.depositUsd - totals.withdrawUsd,
      },
      pools: packed,
    };
    activityState = {
      status: "ready",
      startedAt: activityCache.startedAt,
      finishedAt: activityCache.finishedAt,
      error: null,
    };
    await saveActivityCache();
  } catch (error) {
    activityState = {
      ...activityState,
      status: activityCache.totals ? "ready" : "error",
      finishedAt: new Date().toISOString(),
      error: error.message,
    };
    activityCache.status = activityCache.totals ? "ready" : "error";
    activityCache.error = error.message;
    setTimeout(() => queueActivity(pools), 8000);
  }
}

function queueHistory(body) {
  const today = utcDateKey(Date.now());
  const haveToday = (historyCache.days || []).some((day) => day.date === today && day.dau > 0);
  const fresh =
    historyCache.version === HISTORY_VERSION &&
    historyCache.status === "ready" &&
    haveToday &&
    (historyCache.days || []).length >= Math.min(REPORT_DAYS, 2) &&
    Date.now() - (historyCache.updatedAt || 0) < REPORT_INTERVAL_MS;
  if (fresh) {
    historyState = {
      status: "ready",
      startedAt: historyCache.startedAt || historyState.startedAt,
      finishedAt: historyCache.finishedAt || historyState.finishedAt,
      error: null,
    };
    return;
  }
  if (historyInflight) return;
  historyInflight = runHistory(body).finally(() => {
    historyInflight = null;
  });
}

function dayBucket() {
  return {
    users: new Set(),
    depositUsers: new Set(),
    withdrawUsers: new Set(),
    depositEvents: 0,
    withdrawEvents: 0,
    depositUsd: 0,
    withdrawUsd: 0,
  };
}

async function runHistory(body) {
  historyState = {
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  };
  historyCache.status = "running";
  const pools = body.pools || [];
  const lookup = poolLookup(pools);
  const windowEnd = Date.now();
  const endDate = new Date(windowEnd);
  const windowStart = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate() - (REPORT_DAYS - 1));
  const hourStart = windowEnd - 24 * 60 * 60 * 1000;
  const days = new Map();
  const hours = new Map();
  for (let i = REPORT_DAYS - 1; i >= 0; i -= 1) {
    const date = utcDateKey(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate() - i));
    days.set(date, dayBucket());
  }
  for (let i = 23; i >= 0; i -= 1) {
    hours.set(utcHourKey(windowEnd - i * 60 * 60 * 1000), { users: new Set(), depositUsd: 0, events: 0 });
  }

  try {
    const batches = await Promise.all(
      ACTIVITY_TYPES.map(async (eventType) => ({
        eventType,
        nodes: await pageRecentEvents(eventType.name, windowStart, 2500),
      })),
    );
    for (const { eventType, nodes } of batches) {
      for (const node of nodes) {
        const ts = Date.parse(node.timestamp);
        if (!Number.isFinite(ts) || ts < windowStart) continue;
        const json = node.contents?.json || {};
        const pool = lookup.get(`${json.market_id}:${json.reserve}`);
        if (!pool) continue;
        const sender = String(json.sender || node.sender?.address || "");
        if (!sender) continue;
        const date = utcDateKey(ts);
        if (!days.has(date)) days.set(date, dayBucket());
        const bucket = days.get(date);
        const decimals = Number.isFinite(pool.decimals) ? pool.decimals : 9;
        const usd = (num(json.amount) / 10 ** decimals) * pool.price;
        bucket.users.add(sender);
        if (eventType.kind === "deposit") {
          bucket.depositEvents += 1;
          bucket.depositUsd += usd;
          bucket.depositUsers.add(sender);
        } else if (eventType.kind === "withdraw") {
          bucket.withdrawEvents += 1;
          bucket.withdrawUsd += usd;
          bucket.withdrawUsers.add(sender);
        }
        if (ts >= hourStart) {
          const hour = utcHourKey(ts);
          if (!hours.has(hour)) hours.set(hour, { users: new Set(), depositUsd: 0, events: 0 });
          const hourBucket = hours.get(hour);
          hourBucket.users.add(sender);
          hourBucket.events += 1;
          if (eventType.kind === "deposit") hourBucket.depositUsd += usd;
        }
      }
    }

    const packedDays = [...days.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, bucket]) => ({
        ...emptyDay(date),
        dau: bucket.users.size,
        depositUsers: bucket.depositUsers.size,
        withdrawUsers: bucket.withdrawUsers.size,
        depositEvents: bucket.depositEvents,
        withdrawEvents: bucket.withdrawEvents,
        depositUsd: bucket.depositUsd,
        withdrawUsd: bucket.withdrawUsd,
        netDepositUsd: bucket.depositUsd - bucket.withdrawUsd,
      }));
    const today = packedDays[packedDays.length - 1];
    if (today) {
      today.supplyUsd = body.totals?.supplyUsd ?? null;
      today.borrowUsd = body.totals?.borrowUsd ?? null;
      today.suppliers = body.totals?.suppliers ?? null;
      today.currentSuppliers = depositorCache.pools
        ? Object.values(depositorCache.pools).reduce((sum, pool) => sum + (pool.supply?.current || 0), 0)
        : null;
      today.capturedAt = new Date().toISOString();
    }

    historyCache = {
      version: HISTORY_VERSION,
      updatedAt: Date.now(),
      startedAt: historyState.startedAt,
      finishedAt: new Date().toISOString(),
      nextRunAt: new Date(Date.now() + REPORT_INTERVAL_MS).toISOString(),
      status: "ready",
      error: null,
      days: packedDays,
      hours: [...hours.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([hour, bucket]) => ({
          hour,
          users: bucket.users.size,
          events: bucket.events,
          depositUsd: bucket.depositUsd,
        })),
    };
    historyState = {
      status: "ready",
      startedAt: historyCache.startedAt,
      finishedAt: historyCache.finishedAt,
      error: null,
    };
    await saveHistoryCache();
  } catch (error) {
    historyState = {
      ...historyState,
      status: historyCache.days?.length ? "ready" : "error",
      finishedAt: new Date().toISOString(),
      error: error.message,
    };
    historyCache.status = historyCache.days?.length ? "ready" : "error";
    historyCache.error = error.message;
    setTimeout(() => queueHistory(body), 12000);
  }
}

function queueScan(pools) {
  if (historyInflight || historyState.status === "running") {
    setTimeout(() => queueScan(pools), 1500);
    return;
  }
  const stale = Date.now() - (depositorCache.updatedAt || 0) > CACHE_TTL_MS;
  const pending = pools.filter((pool) => stale || !depositorCache.pools[pool.uniqueId]);
  if (!pending.length) {
    scanState = {
      ...scanState,
      status: "ready",
      done: pools.length,
      total: pools.length,
      current: [],
      finishedAt: scanState.finishedAt || new Date().toISOString(),
    };
    return;
  }
  if (scanInflight) return;
  scanInflight = runScan(pools, pending).finally(() => {
    scanInflight = null;
  });
}

async function runScan(allPools, pending) {
  scanState = {
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    done: allPools.length - pending.length,
    total: allPools.length,
    current: [],
    error: null,
  };
  const queue = [...pending].sort((a, b) => a.dataVolume - b.dataVolume);
  const workers = Array.from({ length: SCAN_CONCURRENCY }, async () => {
    while (queue.length) {
      const pool = queue.shift();
      if (!pool) return;
      scanState.current = [...scanState.current.filter((item) => item !== pool.uniqueId), pool.uniqueId];
      try {
        const supply = await scanTable(pool.supplyTable, pool.supplyIndex * RAY, pool.price);
        const borrow = await scanTable(pool.borrowTable, pool.borrowIndex * RAY, pool.price);
        depositorCache.pools[pool.uniqueId] = {
          uniqueId: pool.uniqueId,
          scannedAt: new Date().toISOString(),
          supply,
          borrow,
        };
        scanState.done += 1;
        if (scanState.done % 3 === 0) await saveDepositorCache();
      } catch (error) {
        scanState.error = `${pool.uniqueId}: ${error.message}`;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      } finally {
        scanState.current = scanState.current.filter((item) => item !== pool.uniqueId);
      }
    }
  });
  await Promise.all(workers);
  await saveDepositorCache();
  const remaining = allPools.filter((pool) => !depositorCache.pools[pool.uniqueId]).length;
  scanState.done = allPools.length - remaining;
  scanState.status = remaining ? "partial" : "ready";
  scanState.finishedAt = new Date().toISOString();
  if (remaining) {
    setTimeout(() => queueScan(allPools), 4000);
  }
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  try {
    if (url.pathname === "/api/snapshot") {
      const body = await loadSnapshot();
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(body));
      return;
    }
    if (url.pathname === "/api/scan") {
      if (snapshotCache.body) {
        queueActivity(snapshotCache.body.pools);
        queueHistory(snapshotCache.body);
        queueScan(snapshotCache.body.pools);
      }
      keepAlive();
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({
        scan: scanState,
        cachedPools: Object.keys(depositorCache.pools).length,
        activity: activityState,
        report: historyState,
      }));
      return;
    }
    if (url.pathname === "/api/report") {
      if (snapshotCache.body) queueHistory(snapshotCache.body);
      keepAlive();
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({
        report: {
          ...historyState,
          updatedAt: historyCache.updatedAt || null,
          nextRunAt: historyCache.nextRunAt || null,
          daysWanted: REPORT_DAYS,
          days: historyCache.days || [],
          hours: historyCache.hours || [],
        },
      }));
      return;
    }
    if (url.pathname === "/api/warm") {
      const body = await loadSnapshot();
      await warmJobs(WARM_BUDGET_MS || 1);
      keepAlive();
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({
        ok: true,
        scan: scanState,
        activity: activityState,
        report: {
          ...historyState,
          days: historyCache.days || [],
        },
        totals: decorateSnapshot(snapshotCache.body || body).totals,
      }));
      return;
    }
    const relative = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const path = join(ROOT, relative);
    if (!path.startsWith(ROOT)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    const file = await readFile(path);
    response.writeHead(200, { "content-type": TYPES[extname(path)] || "application/octet-stream" });
    response.end(file);
  } catch (error) {
    const status = error.code === "ENOENT" ? 404 : 500;
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: error.message || "request failed" }));
  }
});

if (ON_VERCEL) {
  try {
    const mod = await import("@vercel/functions");
    if (typeof mod.waitUntil === "function") waitUntilFn = mod.waitUntil;
    if (typeof mod.getCache === "function") runtimeCache = mod.getCache({ namespace: "navi-finance" });
  } catch (error) {
    console.error("vercel helpers unavailable", error);
  }
}

await loadDepositorCache();
await loadActivityCache();
await loadHistoryCache();
server.listen(PORT, HOST, () => {
  console.log(`NAVI finance desk http://${HOST}:${PORT}`);
});
setInterval(() => {
  snapshotCache = { at: 0, body: null };
  loadSnapshot().catch((error) => {
    console.error("daily refresh failed", error);
  });
}, REPORT_INTERVAL_MS);
