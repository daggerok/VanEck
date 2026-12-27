/// <reference types="bun" />
/// <reference lib="esnext" />
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import {
  CLOSED_FUNDS, REMOVED_FUNDS, CONTROL_NAMES, HOLDINGS_HEADERS, SEC_UA_DEFAULT, VANECK_ETF_TRUST_CIK, VANECK_FINDER, VAN_ECK_SEED,
  annualizedFromCumulative, applyFundPageSnapshot, nportIsFresh, assertKnownTickers, knownTickers, holdingsWeightCount, nportHoldingRows, nportTickers, parseNportFiling, parseSecCompanyNames, chunkRows, closedFund, compareDisplayDates, cumulativeFromAnnualized, decodeHtmlEntities,
  fetchWithRetry, filterScope, finderForTicker, finderYtdUsable, publishedHasTenors, holdingsGuard, formatAumDisplay, formatMoneyText, formatPercentText, formatVanEckDate,
  dividendYieldBasisOf, frequencyCode, fundPassesDataFilters, historyWindowStartEpoch, indicatedDividendYield, indicatedYieldAllowed,
  inferDistributionFrequency, installSystemCa, isCertError, loadSharedStrings, nasdaqExchangeDisplayName, normalizeFinderFrequency,
  normalizeNumberText, normalizeYahooExchangeName, numberOrNull, paceRequests, parseAumRange, parseHistoryRange, parseHtmlTables,
  parseMaxRetries, parseNasdaqSymdir, parseRange, parseVanEckFundPage, parseVanEckHistory, parseVanEckHistoryXlsx,
  parseVanEckHoldings, parseVanEckHoldingsXlsx, parseVanEckPerformance, parseXlsxSheet, parseYahooExchangeName, paymentsPerYear,
  premiumDiscount, readConfig, resetPacingLanes, resolveControls, runtimeControls, saneYield, sanitizeTicker, seedCatalogEntry,
  selectCandidates, setNetworkTimings, toIsoDate, tooNewForHistory, vaneckEdgarFilingsUrl, vaneckFactSheetUrl, vaneckFundDocuments,
  vaneckFundPageUrl, vaneckHistoryUrl, vaneckHoldingsUrl, vaneckLegacyHoldingsUrl, withReturnsMeta, withoutTooYoungTenors, yahooChartProvenanceUrl,
  yahooChartUrl,
  cliFlags, CLI_FLAGS_HELP,
} from "./update-data";

// ---------------------------------------------------------------------------
// Shared setup: clean environment, pinned TZ, restored fetch / exit code / console / clock
// ---------------------------------------------------------------------------
const scriptsDir = new URL(".", pathToFileURL(__filename).href).pathname;
const read = (relative: string): string => readFileSync(path.join(scriptsDir, "..", relative), "utf8");
const configFile = (): Record<string, string> => JSON.parse(read("scripts/update-data.config.json"));
const realFetch = globalThis.fetch;
const realExitCode = process.exitCode;
const realConsole = { log: console.log, warn: console.warn, error: console.error };
const realSetTimeout = globalThis.setTimeout;
const realNow = Date.now;
const savedEnv = { ...process.env };
const tempDirs: string[] = [];
const isControlVar = (key: string): boolean =>
  (CONTROL_NAMES as readonly string[]).includes(key) || key.startsWith("VANECK_") || ["HISTORICAL_PAGE_SIZE", "NODE_USE_SYSTEM_CA", "ETF_UPDATER_SYSTEM_CA", "GITHUB_STEP_SUMMARY"].includes(key);

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (isControlVar(key)) delete process.env[key];
  process.env.TZ = "UTC";
});
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
  Date.now = realNow;
  process.exitCode = realExitCode ?? 0;
  Object.assign(console, realConsole);
  setNetworkTimings(45_000, 15_000);
  resetPacingLanes(1);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake clock: Date.now and setTimeout advance together, so paced waits are exact and instant. */
function fakeClock(): { waits: number[] } {
  let clock = 1_800_000_000_000;
  const waits: number[] = [];
  Date.now = () => clock;
  globalThis.setTimeout = ((callback: () => void, ms = 0) => { waits.push(ms); clock += ms; return realSetTimeout(callback, 0); }) as unknown as typeof setTimeout;
  return { waits };
}

// ---------------------------------------------------------------------------
// Minimal in-memory ZIP (STORE) writer: XLSX samples without a dependency or a fixture file
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let value = i;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[i] = value >>> 0;
  }
  return table;
})();
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of Array.from(bytes)) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function buildZip(files: Map<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, data] of Array.from(files)) {
    const nameBytes = encoder.encode(name);
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true); localView.setUint16(4, 20, true); localView.setUint32(14, crc, true);
    localView.setUint32(18, data.length, true); localView.setUint32(22, data.length, true); localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30); local.set(data, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true); centralView.setUint16(4, 20, true); centralView.setUint16(6, 20, true);
    centralView.setUint32(16, crc, true); centralView.setUint32(20, data.length, true); centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, nameBytes.length, true); centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local); centrals.push(central); offset += local.length;
  }
  const centralSize = centrals.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true); eocdView.setUint16(8, files.size, true); eocdView.setUint16(10, files.size, true);
  eocdView.setUint32(12, centralSize, true); eocdView.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let position = 0;
  for (const chunk of [...locals, ...centrals, eocd]) { out.set(chunk, position); position += chunk.length; }
  return out;
}
const escapeXml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** `namespaced` mirrors VanEck's real downloads (`<x:row>`/`<x:c>`/`<x:v>`); the parser must read both shapes. */
function sheetXml(rows: string[][], namespaced: boolean): string {
  const p = namespaced ? "x:" : "";
  const body = rows.map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => `<${p}c r="${String.fromCharCode(65 + columnIndex)}${rowIndex + 1}" t="inlineStr"><${p}is><${p}t>${escapeXml(value)}</${p}t></${p}is></${p}c>`).join("");
    return `<${p}row r="${rowIndex + 1}">${cells}</${p}row>`;
  }).join("");
  const root = namespaced ? `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` : `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`;
  return `<?xml version="1.0" encoding="UTF-8"?>${root}<${p}sheetData>${body}</${p}sheetData>${namespaced ? "</x:worksheet>" : "</worksheet>"}`;
}
function buildXlsx(rows: string[][], namespaced = true): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  return buildZip(new Map<string, Uint8Array>([
    ["xl/workbook.xml", encoder.encode('<?xml version="1.0"?><workbook/>')],
    ["xl/worksheets/sheet1.xml", encoder.encode(sheetXml(rows, namespaced))],
  ]));
}

// ---------------------------------------------------------------------------
// Small inline samples
// ---------------------------------------------------------------------------
const EQUITY_HOLDINGS_ROWS = [
  ["Daily Holdings (%)  09/17/2026"],
  [],
  ["Number", "Ticker", "Holding Name", "Identifier (FIGI)", "Shares", "Asset Class", "Market Value (US$)", "Notional Value", "% of Net Assets"],
  ["1", "NEM", "Newmont Corp", "BBG000BPWXK1", "24,875,719", "Stock", "$3,094,290,686.41", "--", "10.89"],
  ["2", "NST AU", "Northern Star Resources Ltd", "BBG00X7YS2P3", "9,000,000", "Stock", "$100,000,000.00", "--", "88.80"],
  ["3", "-USD CASH-", "", "", "0", "Cash", "$57,000,000.00", "--", "0.20"],
  ["4", "--", "Other/Cash", "--", "--", "Cash", "$31,792,656.80", "--", "0.11"],
  ["This information is not recommendations to buy or to sell any security."],
];
/** The equity sheet with every weight cell broken ("--"): the holdings guard rejects it. */
const BROKEN_WEIGHT_ROWS = EQUITY_HOLDINGS_ROWS.map((row, i) => (i > 2 && row.length > 1 ? [...row.slice(0, -1), "--"] : row));
const FIXED_INCOME_HOLDINGS_ROWS = [
  ["Daily Holdings (%)  09/17/2026"],
  [],
  ["Number", "Holding Name", "Maturity", "Identifier (FIGI)", "Coupon", "Asset Class", "Par Value/ Contracts", "Market Value", "Notional Value", "% of Net Assets", "Country", "Currency"],
  ["1", "Celanese US Holdings Inc", "04/01/2027", "BBG00K1ABC23", "6.05", "Corporate", "$1,000,000", "$1,020,000", "--", "1.42", "United States", "USD"],
  ["2", "Celanese US Holdings Inc", "07/15/2029", "BBG00K1XYZ89", "5.75", "Corporate", "$800,000", "$790,000", "--", "1.10", "United States", "USD"],
  ["This information is not recommendations to buy or to sell any security."],
];
const HISTORY_ROWS = [
  ["VanEck Gold Miners ETF - GDX"],
  ["Date", "NAV", "Change", "% Change", "Last Trade", "Volume", "Premium/Discount", "% Premium/Discount", "AUM", "Index Level"],
  ["09/18/2026", "95.67", "0.42", "0.44", "95.48", "5,000,000", "-0.19", "-0.20", "28,418,567,995.87", "1,234.56"],
  ["09/17/2026", "95.25", "-1.10", "-1.14", "95.30", "4,800,000", "0.05", "0.05", "28,300,000,000.00", "1,229.10"],
];
const GDX_PAGE = `<h1>GDX VanEck Gold Miners ETF</h1>
  <div>NAV</div><div>$95.67</div><div>as of September 18, 2026</div>
  <div>YTD RETURNS</div><div>11.22%</div><div>as of September 18, 2026</div>
  <div>Total Net Assets</div><div>$28.42B</div><div>as of September 18, 2026</div>
  <div>Gross Expense Ratio</div><div>0.51%</div><div>Net Expense Ratio</div><div>0.51%</div>
  <div>Inception Date</div><div>05/16/2006</div>`;
const VEEM_PAGE = `<h1>VEEM VanEck MSCI EM Analyst Sentiment ETF</h1>
  <div>NAV</div><div>$24.62</div><div>as of September 18, 2026</div>
  <div>Performance since inception</div><div>-1.48%</div><div>as of September 18, 2026</div>
  <div>Total Net Assets</div><div>$3.69M</div><div>as of September 18, 2026</div>
  <div>Total Expense Ratio</div><div>0.30%</div><div>Inception Date</div><div>09/09/2026</div>
  <p>VanEck MSCI EM Analyst Sentiment ETF (VEEM) seeks to track the price and yield performance of the MSCI Emerging Markets Analyst Sentiment Select Index (NU763973).</p>`;

// ===========================================================================
describe("controls", () => {
  test("precedence: file < advanced < nonblank input < env; blank input inherits, advanced and explicit-empty env clear", () => {
    const c = resolveControls({ CONCURRENCY: 2, TICKERS: "GDX" }, { CONCURRENCY: 3, TICKERS: "SMH" }, { CONCURRENCY: "4", TICKERS: "" }, { CONCURRENCY: "5" });
    expect([c.CONCURRENCY, c.TICKERS]).toEqual(["5", "SMH"]);
    expect(resolveControls({ CONCURRENCY: 2 }, { CONCURRENCY: 3 }, { CONCURRENCY: "4" }).CONCURRENCY).toBe("4");
    expect(resolveControls({ CONCURRENCY: 2 }, {}, { CONCURRENCY: "" }).CONCURRENCY).toBe("2");
    expect(resolveControls({ TICKERS: "GDX" }, { TICKERS: "" }, { TICKERS: "" }).TICKERS).toBe("");
    expect(resolveControls({ TICKERS: "GDX" }, {}, { TICKERS: "SMH" }, { TICKERS: "" }).TICKERS).toBe("");
    expect(resolveControls({ SKIP_YAHOO: true }, {}, {}, { SKIP_YAHOO: "false" }).SKIP_YAHOO).toBe("false");
  });

  test("HISTORICAL_PAGE_SIZE alias is kept and loses to HISTORY_PAGE_SIZE", () => {
    expect(resolveControls({}, {}, {}, { HISTORICAL_PAGE_SIZE: "500" }).HISTORY_PAGE_SIZE).toBe("500");
    expect(resolveControls({}, {}, {}, { HISTORICAL_PAGE_SIZE: "500", HISTORY_PAGE_SIZE: "600" }).HISTORY_PAGE_SIZE).toBe("600");
  });

  test("strict validation: bad ranges, HISTORY_RANGE, MAX_RETRIES < 1, unknown keys, non-scalars, CR/LF/NUL", () => {
    for (const value of [
      { UNKNOWN: 1 }, { SEC_UA: "x\nEVIL=yes" }, { SEC_UA: "x\rfoo" }, { SEC_UA: "x\0bad" }, { CONCURRENCY: 0 }, { MAX_RETRIES: 0 },
      { MAX_RETRIES: -1 }, { MAX_FETCHES: 1.5 }, { REQUEST_SLEEP: "-1" }, { VERBOSE: "maybe" }, { USE_SYSTEM_CA: "maybe" }, { AUM: "1:2:3" },
      { TER: "0.5" }, { HISTORY_RANGE: "forever" }, { HISTORY_RANGE: "0y" }, { PERFORMANCE_1Y: "5:1" }, { TICKERS: ["GDX"] }, { TICKERS: { a: 1 } }, null, [],
    ]) {
      expect(() => resolveControls(value)).toThrow();
      if (value && !Array.isArray(value)) expect(() => resolveControls({}, value)).toThrow();
    }
    expect(() => resolveControls({}, {}, { TICKERS: "GDX\nSMH" })).toThrow();
    expect(() => resolveControls({}, {}, {}, { MAX_RETRIES: "0" })).toThrow();
    expect(() => parseMaxRetries("0")).toThrow();
    expect([parseMaxRetries("1"), parseMaxRetries(""), parseHistoryRange(""), parseHistoryRange("5Y")]).toEqual([1, 3, "max", "5y"]);
    expect(() => parseHistoryRange("2026-01-01")).toThrow();
    expect(() => parseRange("0.35", "TER")).toThrow(/min:max/);
  });

  test("config file: keys equal CONTROL_NAMES and --help, values are strings, the scheduled path equals the defaults", async () => {
    expect(Object.keys(configFile()).sort()).toEqual([...CONTROL_NAMES].sort());
    for (const value of Object.values(configFile())) expect(typeof value).toBe("string");
    expect(resolveControls(configFile(), {}, {}, {})).toEqual(configFile());
    const child = Bun.spawn([process.execPath, path.join(scriptsDir, "update-data.ts"), "--help"], {
      cwd: tmpdir(), stdout: "pipe", stderr: "pipe", env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    });
    const help = await new Response(child.stdout).text();
    await child.exited;
    for (const name of CONTROL_NAMES) {
      const tenor = name.match(/^(PERFORMANCE|TOTAL_RETURN)_(YTD|1Y|3Y|5Y|10Y)$/);
      expect(help).toContain(tenor ? `${tenor[1]}_YTD|1Y|3Y|5Y|10Y` : name);
    }
    const config = readConfig(resolveControls(configFile()));
    expect([config.maxFetches, config.requestSleep, config.concurrency, config.maxRetries, config.historyRange, config.tickers]).toEqual([0, 2, 4, 3, "max", []]);
    expect([config.edgarFallback, config.storeRawDownloads, config.skipYahoo, config.skipVanEck, config.aumRange]).toEqual([true, false, false, false, undefined]);
    expect((await runtimeControls({ TICKERS: "GDX" })).TICKERS).toBe("GDX");
    const c = readConfig({ EDGAR_FALLBACK: "", CONCURRENCY: "", REQUEST_SLEEP: "" });
    expect([c.edgarFallback, c.concurrency, c.requestSleep]).toEqual([true, Number(configFile().CONCURRENCY), Number(configFile().REQUEST_SLEEP)]);
  });
  test("cli flags set their env vars", () => { expect(cliFlags(["-l", "3", "-p", "2"]).env).toEqual({ MAX_FETCHES: "3", CONCURRENCY: "2" }); expect(CLI_FLAGS_HELP).toContain("--limit"); expect(CLI_FLAGS_HELP).toContain("for tests"); });
});

describe("controls 2", () => {
  test("SEC_UA defaults to the daggerok contact and a protected value wins", () => {
    expect(configFile().SEC_UA).toBe("");
    expect([readConfig({}).secUa, readConfig(resolveControls(configFile())).secUa]).toEqual([SEC_UA_DEFAULT, SEC_UA_DEFAULT]);
    expect(resolveControls(configFile(), { SEC_UA: "adv" }, { SEC_UA: "in" }, { SEC_UA: "protected" }).SEC_UA).toBe("protected");
  });

  test("AUM bounds, yield and return filters; a bounded range excludes funds without a value (null, never 0)", () => {
    expect(() => parseAumRange("10X:")).toThrow(/not a number/);
    expect(() => parseAumRange("1..5B:")).toThrow();
    expect([parseAumRange("1.5B:"), parseAumRange("$500M:2B"), parseAumRange("")]).toEqual([{ min: 1.5e9, max: undefined }, { min: 5e8, max: 2e9 }, undefined]);
    expect(parseAumRange("large")).toBeDefined();
    const cfg = (extra: Record<string, string> = {}) => readConfig({ ...resolveControls(configFile()), ...extra });
    const metrics = { ytd: 5, tr1y: 12, tr3y: 40, tr5y: null, cagr3y: 11, cagr5y: null, dividendYield: 2.5, secYield: null };
    expect(fundPassesDataFilters(metrics, cfg())).toBe(true);
    expect([cfg({ DIVIDEND_YIELD: "3:" }), cfg({ PERFORMANCE_1Y: "20:" }), cfg({ PERFORMANCE_3Y: ":10" })].map((c) => fundPassesDataFilters(metrics, c))).toEqual([false, false, false]);
    expect([cfg({ DIVIDEND_YIELD: "2:3" }), cfg({ PERFORMANCE_1Y: "10:" }), cfg({ TOTAL_RETURN_3Y: ":50" })].map((c) => fundPassesDataFilters(metrics, c))).toEqual([true, true, true]);
    expect([cfg({ SEC_YIELD: "0:" }), cfg({ PERFORMANCE_5Y: ":100" }), cfg({ TOTAL_RETURN_5Y: "-100:" })].map((c) => fundPassesDataFilters(metrics, c))).toEqual([false, false, false]);
  });

  test("unknown TICKERS are an error; the MAX_FETCHES cursor is scoped to the filter set and wraps", () => {
    const known = knownTickers(VAN_ECK_SEED.map((f) => f.ticker), [{ ticker: "OLD", dataFile: "./funds/OLD/meta.json" }, { ticker: "TYPO", dataFile: null }]);
    expect(() => assertKnownTickers(["GDX", "NOPE", "TYPO"], known, "the VanEck catalog or published feed")).toThrow("TICKERS: NOPE, TYPO not in the VanEck catalog or published feed");
    expect(() => assertKnownTickers(["GDX", "OLD"], known, "x")).not.toThrow();
    const cfg = (extra: Record<string, string> = {}) => readConfig({ ...resolveControls(configFile()), ...extra });
    expect(filterScope(cfg())).not.toBe(filterScope(cfg({ TICKERS: "GDX SMH" })));
    expect(filterScope(cfg({ TICKERS: "SMH GDX" }))).toBe(filterScope(cfg({ TICKERS: "GDX SMH" })));
    const all = selectCandidates(VAN_ECK_SEED, cfg({ MAX_FETCHES: "3" }), null).map((f) => f.ticker);
    const next = selectCandidates(VAN_ECK_SEED, cfg({ MAX_FETCHES: "3" }), all[2]).map((f) => f.ticker);
    expect(next[0]).not.toBe(all[0]);
    const sorted = VAN_ECK_SEED.map((f) => f.ticker).sort((a, b) => a.localeCompare(b));
    expect(selectCandidates(VAN_ECK_SEED, cfg({ MAX_FETCHES: "3" }), sorted[sorted.length - 1]).map((f) => f.ticker)).toEqual(all);
  });

  test("USE_SYSTEM_CA: auto by default, case-insensitive, restart only on certificate errors", async () => {
    expect(configFile().USE_SYSTEM_CA).toBe("auto");
    for (const v of ["auto", "TRUE", "False"]) expect(resolveControls({}, {}, {}, { USE_SYSTEM_CA: v }).USE_SYSTEM_CA).toBe(v.toLowerCase());
    expect(isCertError({ code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" })).toBe(true);
    expect(isCertError(Object.assign(new Error("fetch failed"), { cause: new Error("unable to get local issuer certificate") }))).toBe(true);
    expect([isCertError({ code: "ECONNRESET" }), isCertError(new Error("HTTP 403"))]).toEqual([false, false]);
    console.error = () => {};
    let calls = 0;
    const reexec = (() => { calls += 1; return undefined as never; }) as () => never;
    installSystemCa("false", reexec, false);
    installSystemCa("auto", reexec, true);
    expect(globalThis.fetch).toBe(realFetch);
    installSystemCa("true", reexec, false);
    expect(calls).toBe(1);
    globalThis.fetch = (async () => { throw new Error("self-signed certificate in certificate chain"); }) as unknown as typeof fetch;
    installSystemCa("auto", reexec, false);
    await fetch("https://x.test");
    expect(calls).toBe(2);
    globalThis.fetch = (async () => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); }) as unknown as typeof fetch;
    installSystemCa("auto", reexec, false);
    await expect(fetch("https://x.test")).rejects.toThrow("reset");
    expect(calls).toBe(2);
  });
});

// ===========================================================================
describe("parsing", () => {
  test("source URLs follow the verified vaneck.com layout; the EDGAR fallback targets the ETF Trust", () => {
    expect(vaneckFundPageUrl("GDX")).toBe("https://www.vaneck.com/us/en/investments/gold-miners-etf-gdx/");
    expect(vaneckFundPageUrl("smh")).toBe("https://www.vaneck.com/us/en/investments/semiconductor-etf-smh/");
    expect(vaneckFundPageUrl("ZZZZ")).toBe("https://www.vaneck.com/us/en/investments/etf-zzzz/");
    expect(vaneckHoldingsUrl("https://www.vaneck.com/us/en/investments/gold-miners-etf-gdx/")).toBe("https://www.vaneck.com/us/en/investments/gold-miners-etf-gdx/downloads/holdings/");
    expect(vaneckHistoryUrl("https://www.vaneck.com/us/en/investments/equity/gdx/overview")).toBe("https://www.vaneck.com/us/en/investments/equity/gdx/overview/downloads/fundhistoprices/");
    expect(vaneckLegacyHoldingsUrl("rsxj")).toBe("https://www.vaneck.com/us/en/etf/equity/rsxj/holdings/download/xlsx/");
    expect(vaneckFactSheetUrl("GDX")).toBe("https://www.vaneck.com/us/en/investments/gold-miners-etf-gdx-fact-sheet.pdf");
    expect(vaneckFactSheetUrl("ZZZZ")).toBeNull();
    expect(vaneckFundDocuments("AFK").statutoryProspectus).toContain("/AFK/index.php?ctype=prospectus");
    expect(VANECK_ETF_TRUST_CIK).toBe("0001137360");
    expect(vaneckEdgarFilingsUrl()).toContain("CIK=0001137360");
    expect(vaneckEdgarFilingsUrl("0000768847")).toContain("CIK=0000768847");
  });

  test("the recorded chart provenance URL carries no wall-clock value, the live one does", () => {
    expect(yahooChartUrl("GDX", 1_789_848_311_000)).toContain("period2=1789848311");
    expect(yahooChartProvenanceUrl("GDX")).toBe("https://query1.finance.yahoo.com/v8/finance/chart/GDX");
  });

  test("text, number and date normalization: placeholders are null, never NaN or 0", () => {
    expect([sanitizeTicker("  gdx "), sanitizeTicker(null)]).toEqual(["GDX", ""]);
    expect(normalizeNumberText("$3,094,290,686.41")).toBe("3094290686.41");
    expect([numberOrNull("$95.67"), numberOrNull("10.89%"), numberOrNull("--"), numberOrNull("—"), numberOrNull(""), numberOrNull("n/a"), numberOrNull(null)]).toEqual([95.67, 10.89, null, null, null, null, null]);
    expect(decodeHtmlEntities("VanEck&nbsp;&amp;&nbsp;Co &lt;ETF&gt; &#39;x&#39; &quot;y&quot;")).toBe("VanEck & Co <ETF> 'x' \"y\"");
    expect([formatVanEckDate("09/18/2026"), formatVanEckDate(""), formatVanEckDate("--")]).toEqual(["Sep 18 2026", "—", "--"]);
    for (const tz of ["Asia/Tokyo", "America/Los_Angeles", "UTC"]) {
      process.env.TZ = tz;
      expect([toIsoDate("9/8/2026"), toIsoDate("Sep 18 2026"), toIsoDate("September 18, 2026"), toIsoDate("not a date")]).toEqual(["2026-09-08", "2026-09-18", "2026-09-18", "not a date"]);
    }
    expect(compareDisplayDates("Sep 18 2026", "Sep 17 2026")).toBeGreaterThan(0);
    expect(compareDisplayDates("Sep 18 2026", "Sep 18 2026")).toBe(0);
    expect([formatAumDisplay(22_753_000_000), formatAumDisplay(1_234_567), formatPercentText(0), formatPercentText(null), formatMoneyText(null)]).toEqual(["$22,753.00 M", "$1.23 M", "0.00%", "—", "—"]);
    expect(chunkRows([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkRows([], 25)).toEqual([]);
  });

  test("HTML tables are returned in document order", () => {
    const tables = parseHtmlTables(`<table><tr><th>Date</th><th>NAV</th></tr><tr><td>09/18/2026</td><td>95.67</td></tr></table><table><tr><td>Number</td><td>Ticker</td></tr><tr><td>1</td><td>NEM</td></tr></table>`);
    expect(tables).toHaveLength(2);
    expect([tables[0][0], tables[1][1]]).toEqual([["Date", "NAV"], ["1", "NEM"]]);
  });

  test("equity holdings: contract column order, local suffixes and cash rows kept, disclosure row dropped, no sheet is no rows", () => {
    const parsed = parseVanEckHoldings(EQUITY_HOLDINGS_ROWS);
    expect(parsed.asOfDate).toBe("Sep 17 2026");
    expect(parsed.headers).toEqual(["Name", "Ticker", "Identifier", "Shares Held", "Asset Category", "Market Value", "Notional Value", "Weight"]);
    expect(parsed.rows).toHaveLength(4);
    for (const row of parsed.rows) expect(row.length).toBe(parsed.headers.length);
    const at = (row: number, header: string) => parsed.rows[row][parsed.headers.indexOf(header)];
    expect([at(0, "Name"), at(0, "Ticker"), at(0, "Identifier"), at(0, "Weight"), at(0, "Notional Value")]).toEqual(["Newmont Corp", "NEM", "BBG000BPWXK1", "10.89%", ""]);
    expect([at(1, "Ticker"), at(2, "Ticker"), at(3, "Name"), at(3, "Ticker"), at(3, "Weight")]).toEqual(["NST AU", "-USD CASH-", "Other/Cash", "", "0.11%"]);
    expect(parsed.rows.some((r) => r.join(" ").includes("not recommendations"))).toBe(false);
    const empty = parseVanEckHoldings([["Nothing here"]]);
    expect([empty.rows, empty.headers]).toEqual([[], HOLDINGS_HEADERS]);
  });
});

describe("parsing 2", () => {
  test('holdings guard: header-only, renamed weight column, broken weights, a bad weight sum and a halved sheet are rejected', () => {
    const headers = ['Name', 'Ticker', 'Weight'];
    const rows = [{ Name: 'A', Ticker: 'A', Weight: '60%' }, { Name: 'B', Ticker: 'B', Weight: '40%' }];
    expect(holdingsGuard(headers, rows, 2)).toBeNull();
    expect(holdingsGuard(headers, [['A', 'A', '60'], ['B', 'B', '40']], null)).toBeNull();
    expect(holdingsGuard([], [], 0)).toBeNull(); // nothing published before: an empty sheet is honest
    expect(holdingsGuard(headers, [], 505)).toContain('no holdings rows');
    expect(holdingsGuard(['Name', 'Ticker', 'Wt'], rows, 2)).toContain('no weight column');
    expect(holdingsGuard(headers, rows.map((row) => ({ ...row, Weight: '6\u200B0' })), 2)).toContain('numeric weight');
    const allocation = [{ Name: 'Cash&Collateral', Ticker: '-', Weight: '100' }, { Name: 'Equities', Ticker: '-', Weight: '476' }];
    expect(holdingsGuard(headers, allocation, 2)).toContain('outside 50..150');
    expect(holdingsGuard(headers, allocation, 2, ['sum'])).toBeNull();
    expect(holdingsGuard(headers, rows, 5)).toContain('less than half');
  });

  test("fixed-income holdings: Maturity switches the column set, the FIGI keeps duplicate issuers apart", () => {
    const parsed = parseVanEckHoldings(FIXED_INCOME_HOLDINGS_ROWS);
    expect(parsed.headers).toEqual(["Name", "Maturity", "Identifier", "Coupon", "Asset Category", "Par Value", "Market Value", "Weight", "Country", "Currency"]);
    expect(parsed.rows).toHaveLength(2);
    const at = (row: number, header: string) => parsed.rows[row][parsed.headers.indexOf(header)];
    expect([at(0, "Identifier"), at(1, "Identifier")]).toEqual(["BBG00K1ABC23", "BBG00K1XYZ89"]);
    expect(at(0, "Name")).toBe(at(1, "Name"));
    expect([at(0, "Maturity"), at(0, "Coupon"), at(0, "Country"), at(0, "Currency")]).toEqual(["Apr 01 2027", "6.05", "United States", "USD"]);
  });

  test("NAV history keeps the descending provider order and derives premium/discount from NAV and Last Trade", () => {
    const parsed = parseVanEckHistory(HISTORY_ROWS);
    expect(parsed.rows.map((r) => r[0])).toEqual(["Sep 18 2026", "Sep 17 2026"]);
    const nav = Number(parsed.rows[0][parsed.headers.indexOf("NAV")].replace(/[^-\d.]/g, ""));
    const close = Number(parsed.rows[0][parsed.headers.indexOf("Close")].replace(/[^-\d.]/g, ""));
    expect(premiumDiscount(close, nav)).toBeCloseTo(-0.1986, 2);
    expect(parsed.rows[0][parsed.headers.indexOf("Total Net Assets")]).toBe("28,418,567,995.87");
    expect(parseVanEckHistory([["No table"]]).rows).toEqual([]);
  });

  test("XLSX bytes: namespaced and bare worksheets are read, end to end for holdings and history", () => {
    for (const namespaced of [true, false]) {
      const bytes = buildXlsx(EQUITY_HOLDINGS_ROWS, namespaced);
      const rows = parseXlsxSheet(bytes, loadSharedStrings(bytes));
      expect([rows[2], rows[3][2]]).toEqual([EQUITY_HOLDINGS_ROWS[2], "Newmont Corp"]);
    }
    const equity = parseVanEckHoldingsXlsx(buildXlsx(EQUITY_HOLDINGS_ROWS));
    expect([equity.asOfDate, equity.rows.length, equity.rows[0][equity.headers.indexOf("Weight")]]).toEqual(["Sep 17 2026", 4, "10.89%"]);
    const bonds = parseVanEckHoldingsXlsx(buildXlsx(FIXED_INCOME_HOLDINGS_ROWS));
    expect([bonds.headers.includes("Ticker"), bonds.rows.length]).toEqual([false, 2]);
    expect(parseVanEckHistoryXlsx(buildXlsx(HISTORY_ROWS)).rows[0][0]).toBe("Sep 18 2026");
  });
});

describe("parsing 3", () => {
  test("N-PORT sheet (shared nport-reader): empty missing numbers, the position's own identifier, tickers only for U.S. equities", () => {
    const filing = parseNportFiling(`<invstOrSec><name>Newmont Corp</name><cusip>651639106</cusip><balance>100.00000000</balance><curCd>USD</curCd><valUSD>6000.50</valUSD><pctVal>60.123456</pctVal><assetCat>EC</assetCat></invstOrSec>
      <invstOrSec><name>Northern Star Resources Ltd</name><cusip>000000000</cusip><identifiers><isin value="AU000000NST8"/><ticker value="NST"/></identifiers><curCd>AUD</curCd><valUSD>3000</valUSD><pctVal>30</pctVal><assetCat>EC</assetCat></invstOrSec>
      <invstOrSec><name>GOLD FUTURE</name><cusip>000000000</cusip><identifiers><other otherDesc="Bloomberg Identifier" value="BBG01GOLD123"/></identifiers><valUSD>10</valUSD><assetCat>DCO</assetCat><derivativeInfo><futrDeriv derivCat="FUT"><descRefInstrmnt><otherRefInst><identifiers><ticker value="GLD"/></identifiers></otherRefInst></descRefInstrmnt></futrDeriv></derivativeInfo></invstOrSec>`);
    const rows = nportHoldingRows(filing, nportTickers(filing.positions, parseSecCompanyNames({ 0: { ticker: "NEM", title: "NEWMONT Corp /DE/" } })));
    expect(rows).toEqual([
      ["Newmont Corp", "NEM", "651639106", "60.1235%", "6000.5", "100", "EC"],
      ["Northern Star Resources Ltd", "", "AU000000NST8", "30%", "3000", "", "EC"],
      ["GOLD FUTURE", "", "BBG01GOLD123", "", "10", "", "DCO"],
    ]);
    expect(rows.every((row) => row.length === HOLDINGS_HEADERS.length)).toBe(true);
  });


  test("fund page: gross and net or a single total expense ratio, SI-only young funds, unreadable pages give nulls", () => {
    const gdx = parseVanEckFundPage(GDX_PAGE, "https://www.vaneck.com/us/en/investments/equity/gdx/overview/");
    expect([gdx.nav, gdx.ytdReturn, gdx.totalNetAssets, gdx.inceptionDate, gdx.grossExpenseRatio, gdx.netExpenseRatio]).toEqual([95.67, 11.22, 28_420_000_000, "May 16 2006", 0.51, 0.51]);
    expect([gdx.navAsOf, gdx.ytdAsOf, gdx.totalNetAssetsAsOf]).toEqual(["Sep 18 2026", "Sep 18 2026", "Sep 18 2026"]);
    const smh = parseVanEckFundPage(`<h1>SMH VanEck Semiconductor ETF</h1><div>NAV</div><div>$572.84</div><div>YTD RETURNS</div><div>59.07%</div><div>Total Expense Ratio</div><div>0.35%</div><div>Inception Date</div><div>12/20/2011</div>`, "x");
    expect([smh.nav, smh.ytdReturn, smh.totalExpenseRatio, smh.grossExpenseRatio]).toEqual([572.84, 59.07, 0.35, null]);
    const veem = parseVanEckFundPage(VEEM_PAGE, "x");
    expect([veem.ytdReturn, veem.siReturn, veem.siAsOf, veem.indexTicker, veem.indexName]).toEqual([null, -1.48, "Sep 18 2026", "NU763973", "MSCI Emerging Markets Analyst Sentiment Select Index"]);
    const tiny = parseVanEckFundPage(GDX_PAGE.replace("$28.42B", "$349.4K"), "x");
    expect(tiny.totalNetAssets).toBe(349_400);
    expect(parseVanEckFundPage(GDX_PAGE.replace("$28.42B", "$1,234.56"), "x").totalNetAssets).toBe(1234.56);
    expect(parseVanEckFundPage(GDX_PAGE.replace("$28.42B", "$1.2T"), "x").totalNetAssets).toBe(1_200_000_000_000);
    const sec = applyFundPageSnapshot({ ticker: "BIZD" } as any, { secYield: 9.91 } as any);
    expect([sec.secYield, sec.secYieldValue, sec.secYieldText, (sec.metrics as any).secYield]).toEqual([9.91, 9.91, "9.91%", 9.91]);
    const blank = parseVanEckFundPage("<html><body>Loading…</body></html>", "x");
    for (const key of ["nav", "ytdReturn", "totalNetAssets", "grossExpenseRatio", "netExpenseRatio", "inceptionDate", "siReturn", "siAsOf", "indexTicker", "indexName"]) expect((blank as any)[key]).toBeNull();
  });

  test("performance block: month-end and quarter-end NAV rows, month-end only, or no NAV row at all", () => {
    const monthRow = { Type: "NAV", OneYear: 57.82, CumulativeThreeYear: 251.33, CumulativeFiveYear: 224.1, CumulativeTenYear: 326.5, ThreeYear: 51.58, FiveYear: 26.48, TenYear: 15.59, Life: 5.41 };
    const parsed = parseVanEckPerformance({ data: {
      MonthEndPerformances: [monthRow], MonthEndAsOfDate: "08/31/2026",
      QuarterEndPerformances: [{ Type: "NAV", OneYear: 45.77, ThreeYear: 37.44, Life: 4.06 }, { Type: "Market Price", OneYear: 45.93 }], QuarterEndAsOfDate: "06/30/2026",
    } });
    expect([parsed?.tr1y, parsed?.asOfDate, parsed?.quarterEnd?.asOfDate, parsed?.quarterEnd?.tr1y, parsed?.quarterEnd?.cagr3y, parsed?.quarterEnd?.siAnn]).toEqual([57.82, "Aug 31 2026", "Jun 30 2026", 45.77, 37.44, 4.06]);
    expect(parseVanEckPerformance({ data: { MonthEndPerformances: [monthRow], MonthEndAsOfDate: "08/31/2026" } })?.quarterEnd).toBeNull();
    expect(parseVanEckPerformance({ data: { MonthEndPerformances: [{ Type: "Market Price", OneYear: 1 }] } })).toBeNull();
    expect(parseVanEckPerformance({})).toBeNull();
  });

  test("exchange resolution: Nasdaq symdir codes and Yahoo names map onto the same display names", () => {
    expect(["P", "N", "A", "Q", "Z", "?"].map(nasdaqExchangeDisplayName)).toEqual(["NYSE Arca", "NYSE", "NYSE American", "NASDAQ", "Cboe BZX", null]);
    const map = parseNasdaqSymdir(["ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol", "GDX|VanEck Gold Miners ETF|P|GDX|Y|100|N|GDX", "HODL|VanEck Bitcoin ETF|Z|HODL|Y|100|N|HODL", "File Creation Time: 09182026 20:00|"].join("\r\n"));
    expect([map.get("GDX"), map.get("HODL"), map.has("ACT Symbol"), map.size]).toEqual(["NYSE Arca", "Cboe BZX", false, 2]);
    expect(["NYSEArca", "BTS", "NMS", "NYQ", "NSD", "", null].map(normalizeYahooExchangeName)).toEqual(["NYSE Arca", "Cboe BZX", "NASDAQ", "NYSE", "NSD", null, null]);
    expect([parseYahooExchangeName({ chart: { result: [{ meta: { exchangeName: "NYSEArca" } }] } }), parseYahooExchangeName({})]).toEqual(["NYSEArca", null]);
  });

  test("Investment Finder table: one row per seed fund, verbatim yields with -- as null, impossible cells dropped", () => {
    expect(VAN_ECK_SEED.length).toBe(91);
    expect(Object.keys(VANECK_FINDER).length).toBe(91);
    for (const seed of VAN_ECK_SEED) expect(finderForTicker(seed.ticker)).toBeDefined();
    expect(finderForTicker("ZZZZ")).toBeUndefined();
    expect(finderForTicker("GDX")).toMatchObject({ frequency: "Annual", secYield: 0.41, distributionYield: 0.66, yield12M: 0.97 });
    expect([finderForTicker("BUZZ")?.secYield, finderForTicker("BUZZ")?.distributionYield, finderForTicker("ETHV")?.frequency]).toEqual([-0.46, null, "--"]);
    expect([finderForTicker("EMBX")?.yield12M, finderForTicker("EMBX")?.distributionYield]).toEqual([null, 6.24]);
    expect([finderForTicker("CBON")?.monthEndYtd, finderForTicker("GDX")?.monthEndYtd]).toEqual([5.43, undefined]);
    expect([finderForTicker("RSX")?.liquidationStub, finderForTicker("RSX")?.monthEndTenors?.y1, finderForTicker("VEEM")?.monthEndTenors]).toEqual([true, 3.04, undefined]);
  });
});

// ===========================================================================
describe("metrics", () => {
  test("cumulative and annualized returns are exact inverses, null stays null, premium/discount needs both prices", () => {
    const cumulative = cumulativeFromAnnualized(10, 3);
    expect(cumulative).toBeCloseTo(33.1, 1);
    expect(annualizedFromCumulative(cumulative, 3)).toBeCloseTo(10, 2);
    expect([cumulativeFromAnnualized(null, 3), annualizedFromCumulative(null, 3), cumulativeFromAnnualized(10, 0), annualizedFromCumulative(-100, 3)]).toEqual([null, null, 0, null]);
    expect([premiumDiscount(95.48, 95.67), premiumDiscount(null, 95.67), premiumDiscount(95.48, null), premiumDiscount(95.48, 0)]).toEqual([-0.2, null, null, null]);
  });

  test("distribution frequency: inferred from ex-dates, coded for sorting, payments per year, no invented yield", () => {
    expect(inferDistributionFrequency(["2026-01-05", "2026-02-04", "2026-03-05", "2026-04-06"])).toBe("Monthly");
    expect(inferDistributionFrequency(["2025-09-22", "2025-12-22", "2026-03-23", "2026-06-22"])).toBe("Quarterly");
    expect([inferDistributionFrequency([]), inferDistributionFrequency(["2026-01-05"])]).toEqual(["Unknown", "Unknown"]);
    expect(inferDistributionFrequency(["2025-06-20", "2025-12-22", "2026-06-22"])).toBe("Semiannually");
    expect(inferDistributionFrequency(["2024-01-05", "2025-08-10", "2026-03-02"])).toBe("Irregular");
    expect(["Monthly", "Semiannually", "Irregular", "None", "Unknown", "", null].map(frequencyCode)).toEqual(["01 - Monthly", "06 - Semi-annually", "99 - Irregular", "00 - None", "00 - Unknown", "00 - None", "00 - None"]);
    expect(["Monthly", "Quarterly", "Annual", "Semi-Annual", "Irregular", "Unknown", "Other", "--"].map(paymentsPerYear)).toEqual([12, 4, 1, 2, null, null, null, null]);
    expect(["Annual", "Semi-Annual", "Other", "--", "", null].map(normalizeFinderFrequency)).toEqual(["Annually", "Semiannually", "Other", "Unknown", "Unknown", "Unknown"]);
    expect([indicatedDividendYield(0.25, 4, 95.67), indicatedDividendYield(null, 4, 95.67), indicatedDividendYield(0.25, null, 95.67), indicatedDividendYield(0.25, 4, null), indicatedDividendYield(0.25, 0, 95.67)]).toEqual([1.05, null, null, null, null]);
  });

  test("a stale distribution or a liquidation payout is never published as a yield", () => {
    expect([indicatedYieldAllowed("Dec 23 2024", "Sep 18 2026"), indicatedYieldAllowed("Dec 22 2025", "Sep 18 2026"), indicatedYieldAllowed(null, "Sep 18 2026"), indicatedYieldAllowed("Jul 01 2026", null), indicatedYieldAllowed("—", "Sep 18 2026")]).toEqual([false, true, false, false, false]);
    expect(saneYield(indicatedDividendYield(0.8208, 4, 0.39))).toBeNull();
    expect([saneYield(3.5), saneYield(0), saneYield(null), saneYield(Number.NaN)]).toEqual([3.5, 0, null, null]);
  });

  test("horizons longer than the fund's age at the table date are null (cumulative Life of a young fund is no siAnn)", () => {
    const entry = (inceptionDate: string, value: number) => ({
      inceptionDate,
      metrics: { ytd: 3, tr1y: value, tr3y: value, cagr3y: value, tr5y: null, cagr5y: null, tr10y: null, cagr10y: null, siAnn: value },
      returns: { monthEnd: { asOfDate: "Oct 23 2026", tenorsAsOf: "Sep 30 2026", ytd: 3, yr1: value, yr3: value, sinceInception: value }, quarterEnd: { asOfDate: "Jun 30 2026", yr1: value, sinceInception: value } },
    });
    // TRUF, launched 2026-04-01: Life 8.75 as of 2026-09-30 is cumulative
    const truf = withoutTooYoungTenors(entry("Apr 01 2026", 8.75)) as any;
    expect([truf.metrics.siAnn, truf.metrics.tr1y, truf.metrics.ytd, truf.returns.monthEnd.sinceInception, truf.returns.monthEnd.ytd, truf.returns.quarterEnd.sinceInception]).toEqual([null, null, 3, null, 3, null]);
    // VSOL, 335 days at the table date: VanEck put -36.56 into 1 Year too
    expect((withoutTooYoungTenors(entry("Oct 30 2025", -36.56)) as any).metrics.tr1y).toBeNull();
    // 1.5 years at month end: 1Y and siAnn stay, 3Y goes; the quarter-end table (Jun 30) is younger than a year and loses its 1Y
    const mid = withoutTooYoungTenors(entry("Mar 01 2025", 5)) as any;
    expect([mid.metrics.tr1y, mid.metrics.siAnn, mid.metrics.cagr3y, mid.returns.monthEnd.yr3, mid.returns.quarterEnd.yr1, mid.returns.quarterEnd.sinceInception]).toEqual([5, 5, null, null, 5, 5]);
    const early = withoutTooYoungTenors(entry("Aug 01 2025", 5)) as any;
    expect([early.metrics.siAnn, early.returns.quarterEnd.yr1, early.returns.quarterEnd.sinceInception]).toEqual([5, null, null]);
    // calendar anniversary, not 365 days: launched Oct 01 2023, the fund is not 3 years old on Sep 30 2026 (1095 days, a leap year between)
    expect([(withoutTooYoungTenors(entry("Oct 01 2023", 5)) as any).metrics.cagr3y, (withoutTooYoungTenors(entry("Sep 30 2023", 5)) as any).metrics.cagr3y]).toEqual([null, 5]);
    // old fund and unknown inception keep everything
    expect(withoutTooYoungTenors(entry("May 16 2006", 7))).toEqual(entry("May 16 2006", 7));
    expect(withoutTooYoungTenors(entry("—", 7))).toEqual(entry("—", 7));
  });

  test("the finder month-end YTD keeps its own date and is no YTD in another year; a meta with tenors is detected", () => {
    const row = withReturnsMeta({ metrics: { ytd: 5.43, returnsBasis: "x" }, returns: { monthEnd: { asOfDate: "Sep 30 2026", tenorsAsOf: "Sep 30 2026", ytd: 5.43, ytdAsOf: "Aug 31 2026" } } }) as any;
    expect([row.metrics.ytdAsOf, row.metrics.performanceAsOf]).toEqual(["2026-08-31", "2026-09-30"]);
    const daily = withReturnsMeta({ metrics: { ytd: 11.22, returnsBasis: "x" }, returns: { monthEnd: { asOfDate: "Sep 18 2026", tenorsAsOf: "Aug 31 2026" } } }) as any;
    expect([daily.metrics.ytdAsOf, daily.metrics.performanceAsOf]).toEqual(["2026-09-18", "2026-08-31"]);
    expect([finderYtdUsable("2026"), finderYtdUsable("2027")]).toEqual([true, false]);
    expect([publishedHasTenors({ metrics: { tr1y: 0, siAnn: null } }), publishedHasTenors({ metrics: { tr1y: null, siAnn: null } }), publishedHasTenors(null)]).toEqual([true, false, false]);
  });
});

describe("metrics 2", () => {
  test("returnsBasis and performanceAsOf end the metrics, performanceAsOf is the tenor date and never the NAV date, every row shares one key set", () => {
    const seed = seedCatalogEntry(VAN_ECK_SEED[0]);
    expect(Object.keys(seed.metrics as object).slice(-2)).toEqual(["returnsBasis", "performanceAsOf"]);
    expect(String((seed.metrics as any).returnsBasis).length).toBeGreaterThan(1);
    expect((seed.metrics as any).performanceAsOf).toBeNull();
    const entryWith = (monthEnd: Record<string, unknown>, ytd: number | null) => ({
      ...seed, asOfDate: "Sep 25 2026", returns: { monthEnd, quarterEnd: { asOfDate: "—" } },
      metrics: { ...(seed.metrics as object), ytd, tr1y: 3, returnsBasis: "official VanEck Average Annual Total Returns (NAV)" },
    });
    const withTenor = withReturnsMeta(entryWith({ asOfDate: "Sep 25 2026", tenorsAsOf: "Aug 31 2026" }, 2.3)).metrics as Record<string, unknown>;
    expect([withTenor.performanceAsOf, withTenor.ytdAsOf]).toEqual(["2026-08-31", "2026-09-25"]);
    const pageOnly = withReturnsMeta(entryWith({ asOfDate: "Sep 25 2026" }, null)).metrics as Record<string, unknown>;
    expect([pageOnly.performanceAsOf, pageOnly.ytdAsOf]).toEqual(["2026-09-25", null]);
    const blank = withReturnsMeta({ returns: { monthEnd: { asOfDate: "—" } }, metrics: { returnsBasis: "-" } }).metrics as Record<string, unknown>;
    expect([blank.performanceAsOf, blank.returnsBasis]).toEqual([null, "not yet refreshed from vaneck.com"]);
    const keys = (e: ReturnType<typeof entryWith>) => Object.keys(withReturnsMeta(e).metrics as object).sort().join();
    expect(keys(entryWith({ asOfDate: "—" }, null))).toBe(keys(entryWith({ asOfDate: "Sep 25 2026", tenorsAsOf: "Aug 31 2026" }, 1)));
  });

  test("dividendYieldBasis: one code per yield source, null exactly when the yield is null, same key set on every row", () => {
    const seed = seedCatalogEntry(VAN_ECK_SEED[0]);
    const row = (m: Record<string, unknown>) => withReturnsMeta({ ...seed, metrics: { ...(seed.metrics as object), ...m } }).metrics as Record<string, unknown>;
    expect(row({}).dividendYieldBasis).toBeNull();
    expect(row({ dividendYield: 3.1, distributionYield: 3.1, dividendYieldBasis: "official-distribution-rate" }).dividendYieldBasis).toBe("official-distribution-rate");
    expect(row({ dividendYield: 1.05, distributionYield: null, dividendYieldBasis: "indicated" }).dividendYieldBasis).toBe("indicated");
    // a row published before the key existed is classified from its own numbers
    expect(row({ dividendYield: 3.1, distributionYield: 3.1 }).dividendYieldBasis).toBe("official-distribution-rate");
    expect(row({ dividendYield: 1.05, distributionYield: null }).dividendYieldBasis).toBe("indicated");
    // a stale code never survives a null yield; an unknown code is reclassified
    expect(row({ dividendYield: null, dividendYieldBasis: "indicated" }).dividendYieldBasis).toBeNull();
    expect(dividendYieldBasisOf({ dividendYield: 2, distributionYield: null, dividendYieldBasis: "bogus" })).toBe("indicated");
    const keys = (m: Record<string, unknown>) => Object.keys(row(m)).sort().join();
    expect(keys({})).toBe(keys({ dividendYield: 3.1, distributionYield: 3.1 }));
    expect(Object.keys(seed.metrics as object)).toContain("dividendYieldBasis");
  });

  test("HISTORY_RANGE window start is explicit, max starts at 0", () => {
    const now = 1_789_848_311;
    expect([historyWindowStartEpoch("max", now), historyWindowStartEpoch("5y", now)]).toEqual([0, Math.floor(now - 5 * 365.25 * 86_400)]);
  });
});

// ===========================================================================
// Sandbox: the real script is copied into a temp dir so main() writes under <tmp>/api/vaneck
// ===========================================================================
const FUNDS = ["EINC", "GDX", "SMH"];
// the Yahoo daily chart, read once per fund (period1=0, the swing block's URL) and reused by the swing, dividends and
// benchmark blocks; a HISTORY_RANGE window gets the same answer: 300 closes rising 0.1 a day from 2025-01-02
const SWING_CHART_URL = /query1\.finance\.yahoo\.com\/v8\/finance\/chart\/[^?]+\?period1=0&period2=\d+&interval=1d&includePrePost=false/;
const swingFirstBar = Date.UTC(2025, 0, 2) / 1000;
const swingLastBar = swingFirstBar + 299 * 86_400;
// one 0.25 distribution on the last bar of the mock (the dividends block reads it from this same request); listing on the first bar
const swingChartPayload = JSON.stringify({ chart: { result: [{ meta: { exchangeName: "NYSEArca", dataGranularity: "1d", firstTradeDate: swingFirstBar }, timestamp: Array.from({ length: 300 }, (_, i) => swingFirstBar + i * 86_400), indicators: { quote: [{ close: Array.from({ length: 300 }, (_, i) => Math.round((40 + i / 10) * 100) / 100) }], adjclose: [{ adjclose: Array.from({ length: 300 }, (_, i) => Math.round((40 + i / 10) * 100) / 100) }] }, events: { dividends: { [String(swingLastBar)]: { amount: 0.25, date: swingLastBar } } } }] } });
// the pipeline's VEEM is days old on any run date: launched 9 days before the clock, stats as of the clock
const usDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replace(/^(\d{4})-(\d{2})-(\d{2})$/, "$2/$3/$1");
const longDay = (ms: number): string => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const youngVeemPage = (): string => VEEM_PAGE.replace("09/09/2026", usDay(Date.now() - 9 * 86_400_000)).replace(/September 18, 2026/g, longDay(Date.now()));
const pageFor = (ticker: string): string => (ticker === "VEEM" ? youngVeemPage() : GDX_PAGE.replace("GDX VanEck Gold Miners ETF", `${ticker} VanEck ETF`));

function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "vaneck-test-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "scripts"));
  const api = path.join(dir, "api", "vaneck");
  mkdirSync(api, { recursive: true });
  for (const name of ["update-data.ts", "update-data.config.json"]) copyFileSync(path.join(scriptsDir, name), path.join(dir, "scripts", name));
  const urls: string[] = [];
  let down: string[] = [];
  let emptyHoldings: string[] = [];
  let htmlHistory: string[] = [];
  let holdingsSheet = EQUITY_HOLDINGS_ROWS;
  let historySheet = HISTORY_ROWS;
  let stallHoldings = false;
  let pages: Record<string, string> = {};
  let performanceJson: string | null = null;
  let inFlight = 0, peak = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (down.some((part) => url.includes(part))) return new Response("gone", { status: 404 });
    const slug = /\/investments\/[a-z-]*-([a-z]+)\/(downloads\/(holdings|fundhistoprices)\/)?$/.exec(url);
    if (slug) {
      const ticker = slug[1].toUpperCase();
      inFlight += 1; peak = Math.max(peak, inFlight);
      try {
        await new Promise((resolve) => realSetTimeout(resolve, 30));
        if (!slug[2]) return new Response(pages[ticker] ?? pageFor(ticker));
        if (slug[3] === "holdings" && emptyHoldings.includes(ticker)) return new Response(new Uint8Array(0));
        // vaneck.com answers a missing download with its HTML page and HTTP 200, never a 404
        if (slug[3] === "fundhistoprices" && htmlHistory.includes(ticker)) return new Response("<html><body>VanEck</body></html>");
        if (slug[3] === "holdings" && stallHoldings) {
          stallHoldings = false;
          const signal = init?.signal;
          return new Response(new ReadableStream({ start(controller) { signal?.addEventListener("abort", () => controller.error(signal.reason)); } }));
        }
        return new Response(slug[3] === "holdings" ? buildXlsx(holdingsSheet) : buildXlsx(historySheet));
      } finally { inFlight -= 1; }
    }
    if (url.includes("/v8/finance/chart/")) return new Response(swingChartPayload);
    if (url.includes("/PerformanceHistoryBlock/") && performanceJson !== null) return new Response(performanceJson);
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const run = async (env: Record<string, string> = {}, opts: { timings?: [number, number]; lines?: string[] } = {}): Promise<unknown> => {
    const mod = await import(path.join(dir, "scripts", "update-data.ts"));
    if (opts.timings) mod.setNetworkTimings(...opts.timings);
    console.log = console.warn = console.error = () => {};
    if (opts.lines) console.log = (line?: unknown) => { opts.lines!.push(...String(line).split("\n")); };
    try {
      await mod.main([], { REQUEST_SLEEP: "0", CONCURRENCY: "1", MAX_RETRIES: "1", EDGAR_FALLBACK: "false", USE_SYSTEM_CA: "false", TICKERS: FUNDS.join(" "), ...env });
      return null;
    } catch (error) {
      return error;
    } finally {
      Object.assign(console, realConsole);
    }
  };
  const readFile = (rel: string): string => readFileSync(path.join(api, rel), "utf8");
  const json = (rel: string) => JSON.parse(readFile(rel));
  const files = (): string[] => (readdirSync(api, { recursive: true }) as string[]).filter((f) => statSync(path.join(api, f)).isFile()).sort();
  const backdate = (): void => { for (const f of files()) utimesSync(path.join(api, f), 1_000_000_000, 1_000_000_000); };
  const touched = (): string[] => files().filter((f) => statSync(path.join(api, f)).mtimeMs !== 1_000_000_000_000);
  const row = (ticker: string) => json("index.json").funds.find((fund: any) => fund.ticker === ticker);
  /** The sandboxed module itself (its CLOSED_FUNDS is the list main() reads). */
  const load = () => import(path.join(dir, "scripts", "update-data.ts"));
  return {
    api, urls, run, load, readFile, json, files, backdate, touched, row,
    setDown: (...parts: string[]) => { down = parts; },
    setEmptyHoldings: (...tickers: string[]) => { emptyHoldings = tickers; },
    setHtmlHistory: (...tickers: string[]) => { htmlHistory = tickers; },
    setHoldingsSheet: (rows: string[][]) => { holdingsSheet = rows; },
    setHistorySheet: (rows: string[][]) => { historySheet = rows; },
    stallNextHoldings: () => { stallHoldings = true; },
    setPage: (ticker: string, html: string) => { pages[ticker] = html; },
    setPerformance: (json: unknown) => { performanceJson = json === null ? null : JSON.stringify(json); },
    peak: () => peak,
  };
}

describe("pipeline", () => {
  test("a first run publishes the 89 funds that are not on REMOVED_FUNDS; every row has the same metrics keys and null (never 0) for unknown horizons", async () => {
    const box = sandbox();
    expect(await box.run()).toBeNull();
    const funds = box.json("index.json").funds;
    expect(funds).toHaveLength(89);
    const keys = Object.keys(funds[0].metrics).sort();
    for (const fund of funds) {
      expect(Object.keys(fund.metrics).sort()).toEqual(keys);
      expect(fund.metrics.returnsBasis).toBeTruthy();
    }
    // every row carries the 52-week keys from its history pages (range-52w block)
    const RANGE_KEYS = ["week52Low", "week52High", "range52w", "range52wClose", "range52wAsOf", "range52wSince", "range52wBasis"];
    for (const fund of funds) expect(Object.keys(fund.metrics)).toEqual(expect.arrayContaining(RANGE_KEYS));
    // the swing keys from the Yahoo daily closes (period1=0) of the funds the run updated (swing block); catalog-only rows stay null
    const SWING_KEYS = ["pctFrom52wHigh", "athPrice", "athDate", "athBasis", "pctFromAth", "volatility1y", "sigmaFromMean60d", "high60d", "low60d"];
    for (const fund of funds) expect(Object.keys(fund.metrics).slice(-51, -42)).toEqual(SWING_KEYS);
    // the dividend keys after the swing keys; the same Yahoo request feeds them (dividends block, tap mode), no extra request
    const DIVIDEND_KEYS = ["dividendRate", "dividendGrowth", "dividendGrowth3y", "dividendGrowth5y", "dividendStreak", "dividendCut10y", "paymentsPerYear", "payFrequency"];
    for (const fund of funds) expect(Object.keys(fund.metrics).slice(-42, -34)).toEqual(DIVIDEND_KEYS);
    // the benchmark keys against SPY and QQQ from the same chart (benchmark block, tap mode); the mock gives every ticker the same
    // 300 bars, so each fund equals the benchmarks: under a year of calendar history (horizons null), beta and correlation 1
    const BENCHMARK_KEYS = ["perf1y", "perf3y", "perf5y", "perf10y", "perfSi", "maxDrawdown1y", "maxDrawdown3y", "maxDrawdown5y", "maxDrawdown10y",
      "vsSpy1y", "vsSpy3y", "vsSpy5y", "vsSpy10y", "beta1ySpy", "corr1ySpy", "upCapture3ySpy", "downCapture3ySpy", "relStrength3mSpy", "stressReturnSpy", "stressBasisSpy",
      "vsQqq1y", "vsQqq3y", "vsQqq5y", "vsQqq10y", "beta1yQqq", "corr1yQqq", "upCapture3yQqq", "downCapture3yQqq", "relStrength3mQqq", "stressReturnQqq", "stressBasisQqq", "benchmarkAsOf"];
    for (const fund of funds) expect(Object.keys(fund.metrics).slice(-34, -2)).toEqual(BENCHMARK_KEYS);
    const gdxDividends = box.row("GDX").metrics;
    expect([gdxDividends.dividendRate, gdxDividends.dividendGrowth, gdxDividends.dividendGrowth3y, gdxDividends.dividendGrowth5y, gdxDividends.dividendStreak, gdxDividends.dividendCut10y]).toEqual([0.25, null, null, null, null, null]);
    // one Yahoo chart per fund: the swing, dividends and benchmark blocks reuse the fund's own full daily chart
    expect(box.urls.filter((url) => url.includes("/v8/finance/chart/")).map((url) => /chart\/([^?]+)/.exec(url)?.[1]).sort()).toEqual([...FUNDS, "QQQ", "SPY"].sort());
    const gdxBench = box.row("GDX").metrics;
    expect([gdxBench.perf1y, gdxBench.vsSpy1y, gdxBench.beta1ySpy, gdxBench.corr1ySpy, gdxBench.relStrength3mQqq, gdxBench.stressReturnSpy]).toEqual([null, null, 1, 1, 0, null]);
    expect(typeof gdxBench.benchmarkAsOf).toBe("string");
    const gdx = box.row("GDX").metrics;
    expect([gdx.athBasis, gdx.athPrice, gdx.high60d, gdx.volatility1y, box.row("VEEM").metrics.athPrice]).toEqual(["daily closes since 2025-01-02", 69.9, 69.9, expect.any(Number), null]);
    expect(box.row("GDX")).toMatchObject({ dataFile: "./funds/GDX/meta.json", holdings: 4, history: 2 });
    expect(box.row("GDX").metrics.tr3y).toBeNull();
    for (const fund of funds) expect(fund.metrics.dividendYieldBasis).toBe(fund.metrics.dividendYield === null ? null : fund.metrics.distributionYield === fund.metrics.dividendYield ? "official-distribution-rate" : "indicated");
    // the mock gives every fund the same 300 daily bars (2025-01-02 to 2025-10-28): 1W to 6M are covered, 1Y and longer are null; the highest close of every covered window is the last one
    const ranges = box.json("ranges.json");
    expect([ranges.windows, ranges.counts, Object.keys(ranges.ranges)]).toEqual([["1W", "1M", "1Q", "6M", "1Y", "2Y", "3Y", "5Y", "10Y"], { symbols: 3 }, ["EINC", "GDX", "SMH"]]);
    expect(ranges.ranges.GDX).toEqual({ asOf: "2025-10-28", close: 69.9, since: "2025-01-02", low: [69.2, 66.9, 60.7, 51.6, null, null, null, null, null], high: [69.9, 69.9, 69.9, 69.9, null, null, null, null, null] });
    const candles = box.json("candles.json");
    expect([candles.timeframes, candles.counts, Object.keys(candles.candles)]).toEqual([["D", "W", "M", "Q", "Y"], { symbols: 3 }, ["EINC", "GDX", "SMH"]]);
    // one mocked close a calendar day, 40 on 2025-01-02 rising by 0.1 to 69.9 on 2025-10-28 (a Tuesday): D is the last three bars, W starts on Mondays, M, Q, Y on first days, the two years before 2025 have no bars, ath = the highest close before September and before October
    expect(candles.candles.GDX).toEqual({ asOf: "2025-10-28", close: 69.9, since: "2025-01-02", D: [["2025-10-26", 69.7, 69.7, 69.7], ["2025-10-27", 69.8, 69.8, 69.8], ["2025-10-28", 69.9, 69.9, 69.9]], W: [["2025-10-13", 68.4, 69, 69], ["2025-10-20", 69.1, 69.7, 69.7], ["2025-10-27", 69.8, 69.9, 69.9]], M: [["2025-08-01", 61.1, 64.1, 64.1], ["2025-09-01", 64.2, 67.1, 67.1], ["2025-10-01", 67.2, 69.9, 69.9]], Q: [["2025-04-01", 48.9, 57.9, 57.9], ["2025-07-01", 58, 67.1, 67.1], ["2025-10-01", 67.2, 69.9, 69.9]], Y: [null, null, ["2025-01-01", 40, 69.9, 69.9]], ath: [[64.1, "2025-08-31"], [67.1, "2025-09-30"]] });
    expect(box.json("funds/GDX/meta.json").holdings.totalRows).toBe(4);
  });

  test("console output: one catalog line, fund lines, two done lines from the reporter, 2-decimal yields", async () => {
    const box = sandbox();
    const lines: string[] = [];
    expect(await box.run({ TICKERS: "GDX SMH" }, { lines })).toBeNull();
    expect(lines.filter((line) => line.startsWith("[ catalog   ] "))).toEqual(["[ catalog   ] 91 VanEck ETFs (official VanEck ETF Guide, AUM as of 06/30/2026)"]);
    expect(lines.some((line) => line === "")).toBe(false);
    const funds = lines.filter((line) => /^\[ +\d+\/2 +\] /.test(line));
    expect(funds).toHaveLength(2);
    for (const line of funds) expect(line).not.toMatch(/(?:div|sec)=-?\d+\.\d{3,}|(?:div|sec)=[^ ]*%/);
    expect(lines.at(-2)).toMatch(/^\[ done {6}\] 2 funds: 2 updated, 0 unchanged, 0 kept, 0 skipped, 0 failed in \d+\.\ds$/);
    expect(lines.at(-1)).toMatch(/^\[ done {6}\] counts: 89 funds \/ \d[\d,]* holdings rows \/ \d[\d,]* history rows$/);
  });

  test("a young fund keeps null horizons; the page's cumulative since-inception of a days-old fund is no siAnn", async () => {
    const box = sandbox();
    expect(await box.run({ TICKERS: "VEEM" })).toBeNull();
    const metrics = box.row("VEEM").metrics;
    for (const key of ["ytd", "tr1y", "tr3y", "tr5y", "tr10y", "cagr3y", "cagr5y", "cagr10y"]) expect(metrics[key]).toBeNull();
    // launched 9 days ago: -1.48 is cumulative over 9 days (was published as siAnn)
    expect([metrics.siAnn, box.json("funds/VEEM/meta.json").returns.monthEnd.sinceInception]).toEqual([null, null]);
  });

  test("a dataFile is null for a row without meta and set for a row with one", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "GDX" });
    expect(box.row("GDX").dataFile).toBe("./funds/GDX/meta.json");
    expect(box.row("SMH").dataFile).toBeNull();
    expect(Object.keys(box.row("SMH").metrics).sort()).toEqual(Object.keys(box.row("GDX").metrics).sort());
  });

  test("a one-ticker run keeps every row and every file of the other funds", async () => {
    const box = sandbox();
    await box.run();
    const before = Object.fromEntries(FUNDS.filter((t) => t !== "EINC").map((t) => [t, box.readFile(`funds/${t}/meta.json`)]));
    const rows = FUNDS.map((t) => box.row(t));
    expect(await box.run({ TICKERS: "EINC" })).toBeNull();
    expect(box.json("index.json").funds).toHaveLength(89);
    for (const t of Object.keys(before)) expect(box.readFile(`funds/${t}/meta.json`)).toBe(before[t]);
    expect(FUNDS.filter((t) => t !== "EINC").map((t) => box.row(t))).toEqual(rows.filter((r) => r.ticker !== "EINC"));
  });
});

describe("pipeline 2", () => {
  test("a second identical run writes nothing", async () => {
    const box = sandbox();
    await box.run();
    box.backdate();
    const before = box.files().map((f) => box.readFile(f));
    expect(await box.run()).toBeNull();
    expect(box.touched()).toEqual([]);
    expect(box.files().map((f) => box.readFile(f))).toEqual(before);
  });

  test("a failed required source keeps the fund exactly as published, the run reports the failure", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "GDX" });
    const rangesBefore = box.readFile("ranges.json");
    const candlesBefore = box.readFile("candles.json");
    box.backdate();
    // the fund page is a required source: any failure keeps the previously published state (a 404 on a download would be an honest absence)
    box.setDown("gold-miners-etf-gdx");
    const error = await box.run({ TICKERS: "GDX" });
    expect(String(error)).toContain("every selected fund failed");
    expect(box.touched()).toEqual([]);
    expect(box.readFile("ranges.json")).toBe(rangesBefore);
    expect(box.readFile("candles.json")).toBe(candlesBefore);
    expect(box.row("GDX")).toMatchObject({ dataFile: "./funds/GDX/meta.json", holdings: 4 });
  });

  test("an empty holdings download is no holdings for a fund that never published any (OUNZ), a failure for one that did", async () => {
    const box = sandbox();
    box.setEmptyHoldings("OUNZ");
    expect(await box.run({ TICKERS: "OUNZ" })).toBeNull();
    expect(box.row("OUNZ")).toMatchObject({ dataFile: "./funds/OUNZ/meta.json", holdings: 0, history: 2 });
    expect(box.json("funds/OUNZ/meta.json").holdings.totalRows).toBe(0);
    await box.run({ TICKERS: "GDX" });
    box.backdate();
    box.setEmptyHoldings("GDX");
    expect(String(await box.run({ TICKERS: "GDX" }))).toContain("every selected fund failed");
    expect(box.touched()).toEqual([]);
    expect(box.row("GDX")).toMatchObject({ holdings: 4 });
  });

  test("holdings that fail the guard (no header row -> 0 rows, broken weights) keep the fund exactly as published and report it failed", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "GDX" });
    box.backdate();
    const before = box.files().map((f) => box.readFile(f));
    const noHeader = EQUITY_HOLDINGS_ROWS.filter((row) => !row.includes("Holding Name")); // parses to 0 rows
    for (const sheet of [noHeader, BROKEN_WEIGHT_ROWS]) {
      box.setHoldingsSheet(sheet);
      const lines: string[] = [];
      expect(String(await box.run({ TICKERS: "GDX" }, { lines }))).toContain("every selected fund failed");
      expect(lines.find((line) => line.includes(" GDX "))).toMatch(/ failed .*holdings guard: /);
      expect(box.touched()).toEqual([]);
      expect(box.files().map((f) => box.readFile(f))).toEqual(before);
    }
  });

  test("a new fund whose holdings fail the guard, or that no source answers, is failed with a catalog-only row and no files", async () => {
    const box = sandbox();
    expect(await box.run({ TICKERS: "SMH" })).toBeNull();
    box.setHoldingsSheet(BROKEN_WEIGHT_ROWS);
    for (const down of [[], ["gold-miners-etf-gdx", "/GDX"]]) {
      box.setDown(...down);
      const lines: string[] = [];
      expect(String(await box.run({ TICKERS: "GDX" }, { lines }))).toContain("every selected fund failed");
      expect(lines.find((line) => line.includes(" GDX "))).toMatch(down.length ? / failed .*fund page/ : / failed .*holdings guard: /);
      expect(box.files().filter((f) => f.startsWith("funds/GDX"))).toEqual([]);
      expect(box.row("GDX")).toMatchObject({ dataFile: null, holdings: 0, history: 0 });
      expect(Object.keys(box.row("GDX").metrics).sort()).toEqual(Object.keys(box.row("SMH").metrics).sort());
      expect(box.row("GDX").metrics.returnsBasis).toBeTruthy();
    }
    // the catalog-only row is never read back as the published state: the first good refresh publishes the fund from its sources
    box.setDown();
    box.setHoldingsSheet(EQUITY_HOLDINGS_ROWS);
    expect(await box.run({ TICKERS: "GDX" })).toBeNull();
    const meta = box.json("funds/GDX/meta.json");
    expect(meta.asOfDate).not.toBe("—");
    expect(box.row("GDX")).toMatchObject({ dataFile: "./funds/GDX/meta.json", holdings: 4, history: 2, asOfDate: meta.asOfDate });
  });
});

describe("pipeline 3", () => {
  test("a performance block without a NAV row keeps a fund that published tenors; the finder YTD is dated 08-31", async () => {
    const box = sandbox();
    // CBON's page shows a SEC yield instead of a YTD stat, so YTD is backfilled from the finder month end (08/31/2026)
    box.setPage("CBON", GDX_PAGE.replace("GDX VanEck Gold Miners ETF", "CBON VanEck ETF").replace(/<div>YTD RETURNS<\/div><div>11.22%<\/div><div>as of September 18, 2026<\/div>/, "")
      + '<div data-pageid="123"></div><ve-performancehistoryblock data-blockid="456"></ve-performancehistoryblock>');
    box.setPerformance({ data: { MonthEndPerformances: [{ Type: "NAV", OneYear: 8.48, ThreeYear: 5.46, FiveYear: 2.05, TenYear: 2.88, Life: 2.46 }], MonthEndAsOfDate: "09/30/2026" } });
    expect(await box.run({ TICKERS: "CBON" })).toBeNull();
    const metrics = box.row("CBON").metrics;
    expect([metrics.ytd, metrics.ytdAsOf, metrics.tr1y, metrics.performanceAsOf]).toEqual([finderForTicker("CBON")?.monthEndYtd, "2026-08-31", 8.48, "2026-09-30"]);
    const meta = box.readFile("funds/CBON/meta.json");
    const row = box.row("CBON");
    // the block answers with a changed payload: no NAV row -> failed source, the fund stays as published (was: nulls over the returns)
    box.setPerformance({ data: { MonthEndPerformances: [{ Type: "Nav", OneYear: 8.5 }], MonthEndAsOfDate: "10/31/2026" } });
    const lines: string[] = [];
    await box.run({ TICKERS: "CBON" }, { lines });
    expect(box.readFile("funds/CBON/meta.json")).toBe(meta);
    expect(box.row("CBON")).toEqual(row);
    expect(lines.some((line) => /CBON .*failed|failed.*CBON/.test(line))).toBe(true);
  });

  test("a closed fund is never fetched or reported failed: its files stay as published, its index row says closed, a rerun writes nothing", async () => {
    const entry = { ticker: "GDX", closed: "2026-10-01", source: "https://www.sec.gov/Archives/edgar/data/1/notice.htm" };
    expect(() => closedFund([{ ...entry, closed: "soon" }], "GDX")).toThrow("CLOSED_FUNDS");
    expect(closedFund([entry], "gdx")).toEqual(entry);
    expect(['RSX', 'RSXJ'].map((ticker) => closedFund(CLOSED_FUNDS, ticker)?.closed)).toEqual(['2023-01-12', '2023-01-12']);
    for (const fund of CLOSED_FUNDS) expect(closedFund(CLOSED_FUNDS, fund.ticker)).toEqual(fund); // every real entry is well-formed
    const box = sandbox();
    expect(await box.run()).toBeNull();
    box.backdate();
    const published = box.files().map((f) => [f, box.readFile(f)]);
    const rows = box.json("index.json").funds;
    // the guard would reject GDX's holdings now; a closed fund never gets that far
    const inner = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      return /gdx\/downloads\/holdings\/$/.test(String(input)) ? new Response(buildXlsx(BROKEN_WEIGHT_ROWS)) : inner(input, init);
    }) as unknown as typeof fetch;
    const lists = [CLOSED_FUNDS, (await box.load()).CLOSED_FUNDS];
    for (const list of lists) list.push(entry);
    try {
      // MAX_FETCHES never spends its budget on a closed fund
      expect(selectCandidates(VAN_ECK_SEED, readConfig({ ...resolveControls(configFile()), TICKERS: "GDX SMH", MAX_FETCHES: "1" }), null).map((f) => f.ticker)).toEqual(["SMH"]);
      const lines: string[] = [];
      expect(await box.run({}, { lines })).toBeNull();
      expect(calls.filter((url) => /gdx/i.test(url))).toEqual([]);
      expect(calls.length).toBeGreaterThan(0);
      expect(process.exitCode).not.toBe(1);
      expect(lines.filter((line) => / failed /.test(line) && line.includes("GDX"))).toEqual([]);
      expect(box.touched()).toEqual(["index.json"]);
      expect(published.filter(([f]) => f !== "index.json").map(([f]) => [f, box.readFile(f)])).toEqual(published.filter(([f]) => f !== "index.json"));
      const after = box.json("index.json").funds;
      expect(after).toHaveLength(rows.length);
      expect(box.row("GDX")).toEqual({ ...rows.find((row: any) => row.ticker === "GDX"), status: "closed", closedDate: "2026-10-01", closedSource: entry.source });
      expect(after.filter((row: any) => row.ticker !== "GDX")).toEqual(rows.filter((row: any) => row.ticker !== "GDX"));
      // a rerun, also one that asks for the closed fund alone, writes nothing and requests nothing for it
      box.backdate();
      calls.length = 0;
      expect(await box.run()).toBeNull();
      expect(await box.run({ TICKERS: "GDX" })).toBeNull();
      expect(box.touched()).toEqual([]);
      expect(calls.filter((url) => /gdx/i.test(url))).toEqual([]);
      // on the REMOVED_FUNDS list: a run with TICKERS keeps it, a full run drops its row and files, and the next one does not bring it back
      const removed = [REMOVED_FUNDS, (await box.load()).REMOVED_FUNDS];
      for (const list of removed) list.push("GDX");
      expect(await box.run({ TICKERS: "SMH" })).toBeNull();
      expect(box.json("index.json").funds).toHaveLength(rows.length);
      const left = rows.map((row: any) => row.ticker).filter((ticker: string) => !REMOVED_FUNDS.includes(ticker));
      for (let i = 0; i < 2; i++) {
        expect(await box.run({ TICKERS: "", MAX_FETCHES: "1" })).toBeNull();
        expect(box.json("index.json").funds.map((row: any) => row.ticker)).toEqual(left);
        expect(box.files().filter((f) => f.includes("GDX/"))).toEqual([]);
      }
      for (const list of removed) list.splice(list.indexOf("GDX"), 1);
    } finally {
      for (const list of lists) list.splice(list.indexOf(entry), 1);
    }
  });

  test("EDGAR_FALLBACK: a failed holdings download takes the fund's own N-PORT-P filing only when it is newer; false never asks SEC", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "GDX" }); // published: the 09/17/2026 daily holdings, 4 rows
    box.backdate();
    // GDX is series S000009191 of VanEck ETF Trust; the accession prefix 0001410368 is the filer agent, the archive folder the trust
    let period = "2026-06-30";
    let series = "S000009191";
    const nportXml = () => `<edgarSubmission><formData><genInfo><regCik>0001137360</regCik><seriesId>${series}</seriesId><repPdDate>${period}</repPdDate></genInfo>
      <invstOrSecs><invstOrSec><name>Newmont Corp</name><cusip>651639106</cusip><identifiers><isin value="US6516391066"/></identifiers><balance>100.00000000</balance><valUSD>6000.50000000</valUSD><pctVal>60.123456</pctVal><assetCat>EC</assetCat></invstOrSec>
      <invstOrSec><name>Cash</name><cusip>000000000</cusip><identifiers><other otherDesc="internal" value="CASHUSD"/></identifiers><valUSD>4000</valUSD><pctVal>39.876544</pctVal></invstOrSec></invstOrSecs></formData></edgarSubmission>`;
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (/\/downloads\/holdings\/$|\/holdings\/download\/xlsx\/$/.test(url)) { box.urls.push(url); return new Response("busy", { status: 500 }); }
      if (!url.startsWith("https://www.sec.gov/")) return inner(input, init);
      box.urls.push(url);
      if (url.endsWith("/company_tickers_mf.json")) return new Response(JSON.stringify({ fields: ["cik", "seriesId", "classId", "symbol"], data: [[1137360, "S000009191", "C000025003", "GDX"]] }));
      if (url.includes("browse-edgar") && url.includes("CIK=S000009191")) return new Response(`<feed><entry><content><accession-number>0001410368-26-086986</accession-number><filing-date>2026-08-26</filing-date><filing-type>NPORT-P</filing-type></content></entry></feed>`);
      if (url === "https://www.sec.gov/Archives/edgar/data/1137360/000141036826086986/primary_doc.xml") return new Response(nportXml());
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const timings: [number, number] = [5000, 1];
    const holdings = () => box.json("funds/GDX/meta.json").holdings;
    // off: no SEC request, the failed download keeps the fund as published
    expect(String(await box.run({ TICKERS: "GDX" }, { timings }))).toContain("every selected fund failed");
    expect(box.urls.filter((url) => url.includes("sec.gov"))).toEqual([]);
    // on, but the June filing is older than the published September holdings: not used, the fund is kept
    expect(String(await box.run({ TICKERS: "GDX", EDGAR_FALLBACK: "true" }, { timings }))).toContain("every selected fund failed");
    expect(box.urls.some((url) => url.includes("primary_doc.xml"))).toBe(true);
    expect(box.touched()).toEqual([]);
    // a filing of another series is never used, even a newer one
    period = "2026-09-30";
    series = "S000034411";
    expect(String(await box.run({ TICKERS: "GDX", EDGAR_FALLBACK: "true" }, { timings }))).toContain("every selected fund failed");
    expect(box.touched()).toEqual([]);
    // the fund's own newer filing replaces the holdings; values the filing lacks stay empty
    series = "S000009191";
    expect(await box.run({ TICKERS: "GDX", EDGAR_FALLBACK: "true" }, { timings })).toBeNull();
    expect(holdings()).toMatchObject({ totalRows: 2, asOfDate: "Sep 30 2026", source: "SEC EDGAR Form N-PORT-P (accession 0001410368-26-086986, report period 2026-09-30)" });
    expect(box.json("funds/GDX/holdings/001.json").rows).toEqual([
      { Name: "Newmont Corp", Ticker: "", Identifier: "651639106", Weight: "60.1235%", "Market Value": "6000.5", "Shares Held": "100", "Asset Category": "EC" },
      { Name: "Cash", Ticker: "", Identifier: "CASHUSD", Weight: "39.8765%", "Market Value": "4000", "Shares Held": "", "Asset Category": "" },
    ]);
    // the same filing again: published unchanged
    box.backdate();
    expect(await box.run({ TICKERS: "GDX", EDGAR_FALLBACK: "true" }, { timings })).toBeNull();
    expect(box.touched()).toEqual([]);
    expect([nportIsFresh("2026-09-30", "2026-09-17", 4), nportIsFresh("2026-09-17", "2026-09-17", 4), nportIsFresh("2026-06-30", null, 0), nportIsFresh("2026-09-30", "Sep 17 2026", 4)]).toEqual([true, false, true, false]);
  });

  test("a NAV history download without its header row fails the source once history was published, never deletes the pages", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "GDX" });
    box.backdate();
    const before = box.files().map((f) => box.readFile(f));
    box.setHistorySheet(HISTORY_ROWS.filter((row) => !row.includes("Last Trade"))); // parses to 0 rows
    expect(String(await box.run({ TICKERS: "GDX" }))).toContain("every selected fund failed");
    expect(box.touched()).toEqual([]);
    expect(box.files().map((f) => box.readFile(f))).toEqual(before);
    expect(box.files()).toContain("funds/GDX/history/001.json");
    // a fund that never published history has nothing to lose: it is still published, with no history
    expect(await box.run({ TICKERS: "SMH" })).toBeNull();
    expect(box.row("SMH")).toMatchObject({ dataFile: "./funds/SMH/meta.json", history: 0, holdings: 4 });
  });

  test("MAX_FETCHES writes a scoped cursor and a TICKERS run leaves it alone", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "", MAX_FETCHES: "1" });
    const first = box.json("update-state.json");
    expect(first.cursor).toBe(VAN_ECK_SEED.map((f) => f.ticker).sort((a, b) => a.localeCompare(b))[0]);
    await box.run({ TICKERS: "GDX", MAX_FETCHES: "0" });
    expect(box.json("update-state.json")).toEqual(first);
  });
});

describe("pipeline 4", () => {
  test("a HISTORY_RANGE run keeps the complete published NAV history and writes nothing (Q25)", async () => {
    const box = sandbox();
    box.setHistorySheet([...HISTORY_ROWS, ["09/18/2020", "35.10", "0.10", "0.29", "35.12", "1,000", "0.02", "0.06", "1,000,000.00", "100.00"]]);
    await box.run({ TICKERS: "GDX" });
    expect(box.json("funds/GDX/meta.json").history.totalRows).toBe(3);
    box.backdate();
    expect(await box.run({ TICKERS: "GDX", HISTORY_RANGE: "1y" })).toBeNull();
    expect(box.touched()).toEqual([]);
  });

  test("a relaxed guard still keeps numeric published weights from an all-dash sheet (Q24)", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "GDX" });
    box.backdate();
    const mod = await box.load();
    mod.HOLDINGS_GUARD_RELAX.GDX = ["numeric", "sum"];
    try {
      box.setHoldingsSheet(BROKEN_WEIGHT_ROWS);
      expect(String(await box.run({ TICKERS: "GDX" }))).toContain("every selected fund failed");
    } finally {
      delete mod.HOLDINGS_GUARD_RELAX.GDX;
    }
    expect(box.touched()).toEqual([]);
    expect(holdingsWeightCount(["Name", "Weight"], [{ Name: "A", Weight: "--" }, { Name: "B", Weight: "2%" }])).toBe(1);
  });

  test("TICKERS outside the fund list and the published feed stops the run before any request or write; a stale catalog-only row is dropped (Q27)", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "GDX" });
    const index = box.json("index.json");
    writeFileSync(path.join(box.api, "index.json"), JSON.stringify({ ...index, funds: [...index.funds, { ...index.funds.find((row: any) => row.ticker === "SMH"), ticker: "NOPE", dataFile: null }] }));
    box.backdate();
    box.urls.length = 0;
    expect(String(await box.run({ TICKERS: "GDX NOPE" }))).toContain("TICKERS: NOPE not in the VanEck catalog or published feed; nothing was fetched or written");
    expect([box.urls, box.touched()]).toEqual([[], []]);
    expect(await box.run({ TICKERS: "GDX" })).toBeNull();
    expect(box.row("NOPE")).toBeUndefined();
    expect(box.json("index.json").funds).toHaveLength(89);
  });

  test("a just-launched fund without a NAV history download is published, an older one still fails the source", async () => {
    const box = sandbox();
    // vaneck.com has no history download in a fund's first days and answers its HTML page instead (CGBI, CGMI in Capital-Group, 2026-11-20)
    box.setHtmlHistory("VEEM", "GDX");
    const lines: string[] = [];
    expect(String(await box.run({ TICKERS: "VEEM GDX" }, { lines }))).not.toContain("every selected fund failed");
    expect(lines.find((line) => line.includes(" GDX "))).toMatch(/ failed .*NAV history/);
    expect(box.row("VEEM")).toMatchObject({ dataFile: "./funds/VEEM/meta.json", history: 0, holdings: 4 });
    expect(box.row("GDX")).toMatchObject({ dataFile: null, history: 0 });
    expect(await box.run({ TICKERS: "VEEM" })).toBeNull();
    const today = new Date().toISOString().slice(0, 10);
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    expect([tooNewForHistory(ago(3), today, 0), tooNewForHistory(ago(90), today, 0), tooNewForHistory(ago(3), today, 5), tooNewForHistory("—", today, 0)]).toEqual([true, false, false, false]);
  });

  test("NEW FUNDS announces a fund on its first successful publish, a failed new fund as not published yet (Q28)", async () => {
    const box = sandbox();
    await box.run({ TICKERS: "SMH" });
    const index = box.json("index.json");
    writeFileSync(path.join(box.api, "index.json"), JSON.stringify({ ...index, funds: index.funds.filter((row: any) => row.ticker !== "EINC") }));
    const summary = path.join(box.api, "..", "summary.md");
    process.env.GITHUB_STEP_SUMMARY = summary;
    const news = async (env: Record<string, string>) => { const lines: string[] = []; await box.run(env, { lines }); return lines.filter((line) => line.startsWith("NEW FUNDS")); };
    box.setDown("einc", "EINC");
    expect(await news({ TICKERS: "GDX EINC" })).toEqual(["NEW FUNDS: GDX", "NEW FUNDS (not published yet): EINC"]);
    expect(readFileSync(summary, "utf8")).toContain("### NEW FUNDS\n\nNEW FUNDS: GDX\nNEW FUNDS (not published yet): EINC\n");
    expect(await news({ TICKERS: "GDX EINC" })).toEqual([]);
    box.setDown();
    expect(await news({ TICKERS: "EINC" })).toEqual(["NEW FUNDS: EINC"]);
  });
});

// ===========================================================================
/** Network tests: no pacing, two retries. */
const networkConfig = () => readConfig({ ...resolveControls(configFile()), REQUEST_SLEEP: "0", MAX_RETRIES: "2" });

describe("network", () => {
  test("a stalled request is aborted by the timeout and retried per MAX_RETRIES", async () => {
    setNetworkTimings(30, 1);
    let calls = 0;
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls < 3) return new Promise((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)); });
      return Promise.resolve(new Response("ok"));
    }) as unknown as typeof fetch;
    const res = await fetchWithRetry("https://example.test/a", {}, networkConfig(), "stall");
    expect(await res.text()).toBe("ok");
    expect(calls).toBe(3);
  });

  test("retries are bounded by MAX_RETRIES, a 404 is not retried", async () => {
    setNetworkTimings(30, 1);
    let calls = 0;
    globalThis.fetch = (async () => { calls += 1; return new Response("x", { status: 503 }); }) as unknown as typeof fetch;
    expect((await fetchWithRetry("https://example.test/b", {}, networkConfig(), "busy")).status).toBe(503);
    expect(calls).toBe(3);
    calls = 0;
    globalThis.fetch = (async () => { calls += 1; return new Response("x", { status: 404 }); }) as unknown as typeof fetch;
    expect((await fetchWithRetry("https://example.test/c", {}, networkConfig(), "missing")).status).toBe(404);
    expect(calls).toBe(1);
  });

  test("a body that stalls after the headers is covered by the timeout and fetched again", async () => {
    const box = sandbox();
    box.stallNextHoldings();
    expect(await box.run({ TICKERS: "GDX" }, { timings: [150, 1] })).toBeNull();
    expect(box.urls.filter((url) => url.endsWith("/downloads/holdings/"))).toHaveLength(2);
    expect(box.row("GDX").holdings).toBe(4);
  });
});

describe("network 2", () => {
  test("in-flight peak is 1 at CONCURRENCY=1 and N at CONCURRENCY=N", async () => {
    const one = sandbox();
    await one.run({ CONCURRENCY: "1" });
    expect(one.peak()).toBe(1);
    const three = sandbox();
    await three.run({ CONCURRENCY: "3" });
    expect(three.peak()).toBe(3);
  });

  test("request lanes pace independently: a lane waits one REQUEST_SLEEP between starts, separate lanes start together", async () => {
    const clock = fakeClock();
    const config = { ...networkConfig(), requestSleep: 1 };
    resetPacingLanes(2);
    await Promise.all([paceRequests(config), paceRequests(config), paceRequests(config)]);
    expect(clock.waits).toEqual([1000]);
    clock.waits.length = 0;
    resetPacingLanes(1);
    await Promise.all([paceRequests(config), paceRequests(config)]);
    expect(clock.waits).toEqual([1000]);
  });

  test("HISTORY_RANGE reaches the Yahoo request as explicit period1/period2", async () => {
    const now = 1_789_848_311;
    expect(yahooChartUrl("GDX", now * 1000)).toContain("period1=0&");
    const fiveYears = historyWindowStartEpoch("5y", now);
    expect(yahooChartUrl("GDX", now * 1000, "5y")).toContain(`period1=${fiveYears}&period2=${now}`);
    const box = sandbox();
    await box.run({ TICKERS: "GDX", HISTORY_RANGE: "5y" });
    const request = new URL(box.urls.find((url) => url.includes("/v8/finance/chart/GDX") && !SWING_CHART_URL.test(url))!);
    const [period1, period2] = [Number(request.searchParams.get("period1")), Number(request.searchParams.get("period2"))];
    expect(period1).toBeGreaterThan(0);
    expect(Math.round((period2 - period1) / 86_400 / 365.25)).toBe(5);
  });
});
