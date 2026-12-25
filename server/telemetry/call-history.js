'use strict';

const { formatCallSummary, formatCallSummaryTokens } = require('../tools');
const { buildErrorSummaryTokens, summaryTokensToText } = require('../../shared/summary-tokens');

const MAX_RECENT_CALLS = 120;
const RPC_DEDUP_TTL_MS = 60000;
const RPC_DEDUP_MAX = 200;
const CROSS_ID_DEDUP_TTL_MS = 3000;
const CROSS_ID_DEDUP_MAX = 200;

const RESULT_PREVIEW_TOOLS = new Set([
  'execute_command', 'run_preset', 'background_job', 'check_jobs',
  'project_summary', 'list_directory', 'find_files', 'git', 'lsp',
  'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
  'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
  'node_script', 'node_test', 'node_typecheck',
  'python_test', 'python_lint', 'python_typecheck',
  'available_paths', 'execute',
  'batch', 'batch_read'
]);

function createCallHistory({
  workspaceId,
  allocateCallId,
  redactLogSecrets = (s) => String(s ?? ''),
  pushServerLog = () => {},
  noteSessionActivity = () => {},
  scheduleDashboardPush = () => {}
}) {
  let startedAt = Date.now();
  let totalCalls = 0;
  let totalErrors = 0;
  const recentCalls = [];
  const inFlightCalls = new Map();
  const recentRpcCalls = new Map();
  const recentSigCalls = new Map();
  const toolMetrics = new Map(); // tool -> { calls, errors, totalMs, maxMs, cachedHits, coalescedHits, truncatedCount }

  function pruneRecentSigCalls() {
    const now = Date.now();
    for (const [k, entry] of recentSigCalls.entries()) {
      if (!entry.inFlight && now - entry.ts > CROSS_ID_DEDUP_TTL_MS) {
        recentSigCalls.delete(k);
      }
    }
    while (recentSigCalls.size > CROSS_ID_DEDUP_MAX) {
      const oldestKey = recentSigCalls.keys().next().value;
      if (oldestKey === undefined) break;
      recentSigCalls.delete(oldestKey);
    }
  }

  function getSigEntry(sigKey) {
    return sigKey ? (recentSigCalls.get(sigKey) || null) : null;
  }

  function setSigInFlight(sigKey, promise) {
    if (!sigKey) return;
    recentSigCalls.set(sigKey, { inFlight: true, promise, ts: Date.now() });
    pruneRecentSigCalls();
  }

  function setSigResult(sigKey, result, meta = null) {
    if (!sigKey) return;
    recentSigCalls.set(sigKey, { inFlight: false, result, meta, ts: Date.now() });
    pruneRecentSigCalls();
  }

  function deleteSigEntry(sigKey) {
    if (!sigKey) return;
    recentSigCalls.delete(sigKey);
  }

  function clearSigCache() {
    for (const [k, entry] of recentSigCalls.entries()) {
      if (!entry.inFlight) recentSigCalls.delete(k);
    }
  }

  function pruneRecentRpcCalls() {
    const now = Date.now();
    for (const [k, entry] of recentRpcCalls.entries()) {
      if (!entry.inFlight && now - entry.ts > RPC_DEDUP_TTL_MS) {
        recentRpcCalls.delete(k);
      }
    }
    while (recentRpcCalls.size > RPC_DEDUP_MAX) {
      const oldestKey = recentRpcCalls.keys().next().value;
      if (oldestKey === undefined) break;
      recentRpcCalls.delete(oldestKey);
    }
  }

  function getRpcEntry(rpcKey) {
    return rpcKey ? (recentRpcCalls.get(rpcKey) || null) : null;
  }

  function setRpcInFlight(rpcKey, promise) {
    if (!rpcKey) return;
    recentRpcCalls.set(rpcKey, { inFlight: true, promise, ts: Date.now() });
    pruneRecentRpcCalls();
  }

  function setRpcResult(rpcKey, result) {
    if (!rpcKey) return;
    recentRpcCalls.set(rpcKey, { inFlight: false, result, ts: Date.now() });
    pruneRecentRpcCalls();
  }

  function getInFlight(id) {
    return inFlightCalls.get(id) || null;
  }

  function listInFlight() {
    return [...inFlightCalls.values()].sort((a, b) => b.id - a.id);
  }

  function findRecentCall(id) {
    return recentCalls.find(x => x.id === id) || null;
  }

  function getStats() {
    return {
      totalCalls,
      totalErrors,
      inFlightCount: inFlightCalls.size
    };
  }

  function getToolEfficiencyStats() {
    const tools = [];
    let sumCalls = 0;
    let sumErrors = 0;
    let sumMs = 0;
    let sumCached = 0;
    let sumCoalesced = 0;
    let sumTruncated = 0;
    for (const [tool, m] of toolMetrics.entries()) {
      sumCalls += m.calls;
      sumErrors += m.errors;
      sumMs += m.totalMs;
      sumCached += m.cachedHits;
      sumCoalesced += m.coalescedHits;
      sumTruncated += m.truncatedCount;
      tools.push({
        tool,
        calls: m.calls,
        errors: m.errors,
        errorRate: m.calls > 0 ? Math.round((m.errors / m.calls) * 100) : 0,
        avgMs: m.calls > 0 ? Math.round(m.totalMs / m.calls) : 0,
        maxMs: m.maxMs,
        totalMs: m.totalMs,
        cachedHits: m.cachedHits,
        coalescedHits: m.coalescedHits,
        truncatedCount: m.truncatedCount
      });
    }
    tools.sort((a, b) => (b.calls - a.calls) || (b.totalMs - a.totalMs) || a.tool.localeCompare(b.tool));
    return {
      tools,
      totals: {
        totalCalls: sumCalls,
        totalErrors: sumErrors,
        totalMs: sumMs,
        avgMs: sumCalls > 0 ? Math.round(sumMs / sumCalls) : 0,
        cachedHits: sumCached,
        coalescedHits: sumCoalesced,
        truncatedCount: sumTruncated
      }
    };
  }

  function recordCallStarted(entry) {
    inFlightCalls.set(entry.id, entry);
    scheduleDashboardPush('calls');
  }

  function recordCall(tool, ok, ms, extra = {}) {
    totalCalls++;
    if (!ok) totalErrors++;
    const metricKey = String(tool || '(unknown)');
    const durMs = Math.max(0, Number(ms) || 0);
    let tm = toolMetrics.get(metricKey);
    if (!tm) {
      tm = { calls: 0, errors: 0, totalMs: 0, maxMs: 0, cachedHits: 0, coalescedHits: 0, truncatedCount: 0 };
      toolMetrics.set(metricKey, tm);
    }
    tm.calls++;
    if (!ok) tm.errors++;
    tm.totalMs += durMs;
    if (durMs > tm.maxMs) tm.maxMs = durMs;
    const rawMeta = (extra.meta && typeof extra.meta === 'object') ? extra.meta : null;
    if (rawMeta && rawMeta.cached) tm.cachedHits++;
    if (rawMeta && rawMeta.coalesced) tm.coalescedHits++;
    const isTruncated = !!(
      (rawMeta && (rawMeta.truncated || rawMeta.outputTruncated))
      || (typeof extra.result === 'string' && /\[truncated\b|Output truncated|\.\.\.\s*truncated\b|truncated at \d/i.test(extra.result))
    );
    if (isTruncated) tm.truncatedCount++;
    let argsStr = '';
    try { argsStr = JSON.stringify(extra.args ?? {}); } catch { argsStr = String(extra.args); }
    const fullArgs = argsStr.slice(0, 20000);
    const fullError = extra.error ? String(extra.error).slice(0, 20000) : '';
    const fullResult = (ok && RESULT_PREVIEW_TOOLS.has(tool) && extra.result != null)
      ? redactLogSecrets(String(extra.result)).slice(0, 20000)
      : '';
    const summaryTokens = ok
      ? formatCallSummaryTokens(tool, extra.args, extra.meta)
      : buildErrorSummaryTokens(tool, extra.args, extra.meta, fullError, extra.summary);
    const summary = extra.summary || (ok ? formatCallSummary(tool, extra.args, extra.meta) : summaryTokensToText(summaryTokens));
    const callId = extra.id || allocateCallId();
    const tsVal = extra.ts || new Date().toISOString();
    const startedAtVal = typeof extra.startedAt === 'number' && Number.isFinite(extra.startedAt)
      ? extra.startedAt
      : (Date.parse(tsVal) || Date.now());
    const entry = {
      id: callId,
      ts: tsVal,
      startedAt: startedAtVal,
      tool,
      ok,
      ms,
      summary: String(summary || '').slice(0, 300),
      summaryTokens,
      meta: extra.meta || null,
      args: fullArgs.slice(0, 400),
      error: fullError.slice(0, 600),
      argsFull: fullArgs,
      errorFull: fullError,
      resultFull: fullResult,
      sessionId: extra.sessionId ? String(extra.sessionId).slice(0, 8) : '',
      source: extra.source || 'MCP',
      ua: String(extra.userAgent || '').slice(0, 200),
      workspaceId
    };
    // Maintain strict descending call-id (start-time) order even when long calls finish after later ones
    let insertIdx = 0;
    const numericCallId = Number(callId);
    while (insertIdx < recentCalls.length && Number(recentCalls[insertIdx].id) > numericCallId) {
      insertIdx++;
    }
    recentCalls.splice(insertIdx, 0, entry);
    if (recentCalls.length > MAX_RECENT_CALLS) {
      recentCalls.length = MAX_RECENT_CALLS;
    }
    let logText;
    if (tool === 'batch_read') {
      const m = (extra.meta && typeof extra.meta === 'object') ? extra.meta : {};
      const steps = Array.isArray(m.steps) ? m.steps : (Array.isArray(m.stepSummaries) ? m.stepSummaries : []);
      const total = m.totalCount != null ? Number(m.totalCount) : steps.length;
      const okCnt = m.okCount != null ? Number(m.okCount) : steps.filter(s => s && s.ok && !s.skipped).length;
      const failCnt = m.failedCount != null ? Number(m.failedCount) : steps.filter(s => s && !s.ok && !s.skipped).length;
      const skippedSteps = steps.filter(s => s && s.skipped);
      const skipCnt = m.skippedCount != null ? Number(m.skippedCount) : skippedSteps.length;
      const skippedNames = skippedSteps.map(s => s.tool + (s.id ? `(${s.id})` : '')).join(', ');
      const skipSuffix = skipCnt > 0
        ? `; ${skipCnt} skipped${skippedNames ? ': ' + skippedNames : ''}`
        : '';
      if (ok && failCnt === 0 && skipCnt === 0) {
        const countStr = total > 0 ? ` (${total} call${total === 1 ? '' : 's'})` : '';
        logText = `$ batch_read — Batch Read${countStr} (${ms} ms)`;
      } else if (ok) {
        logText = `$ batch_read — Batch Read (${okCnt}/${total} succeeded, ${failCnt} failed${skipSuffix}) (${ms} ms)`;
      } else {
        logText = `$ batch_read — FAILED (${ms} ms): ${fullError.split(/\r?\n/)[0].slice(0, 200)}${skipSuffix}`;
      }
    } else {
      logText = ok
        ? `$ ${tool} — ${String(summary || tool).slice(0, 220)} (${ms} ms)`
        : `$ ${tool} — FAILED (${ms} ms): ${fullError.split(/\r?\n/)[0].slice(0, 240)}`;
    }
    pushServerLog(ok ? 'ok' : 'error', 'tool', logText, { callId, workspaceId });
    noteSessionActivity(extra.sessionId);
  }

  function recordCallCompleted(tool, ok, ms, extra = {}) {
    inFlightCalls.delete(extra.id);
    recordCall(tool, ok, ms, extra);
    scheduleDashboardPush('calls');
  }

  function clearInFlight() {
    inFlightCalls.clear();
    recentRpcCalls.clear();
    recentSigCalls.clear();
  }

  function reset() {
    recentCalls.length = 0;
    inFlightCalls.clear();
    recentRpcCalls.clear();
    recentSigCalls.clear();
    toolMetrics.clear();
    totalCalls = 0;
    totalErrors = 0;
    startedAt = Date.now();
  }

  return {
    get startedAt() { return startedAt; },
    set startedAt(v) { startedAt = v; },
    get totalCalls() { return totalCalls; },
    set totalCalls(v) { totalCalls = v; },
    get totalErrors() { return totalErrors; },
    set totalErrors(v) { totalErrors = v; },
    recentCalls,
    inFlightCalls,
    recentRpcCalls,
    recentSigCalls,
    pruneRecentRpcCalls,
    pruneRecentSigCalls,
    getRpcEntry,
    setRpcInFlight,
    setRpcResult,
    getSigEntry,
    setSigInFlight,
    setSigResult,
    deleteSigEntry,
    clearSigCache,
    getInFlight,
    listInFlight,
    findRecentCall,
    getStats,
    getToolEfficiencyStats,
    recordCallStarted,
    recordCall,
    recordCallCompleted,
    clearInFlight,
    reset
  };
}

module.exports = {
  MAX_RECENT_CALLS,
  RPC_DEDUP_TTL_MS,
  RPC_DEDUP_MAX,
  CROSS_ID_DEDUP_TTL_MS,
  CROSS_ID_DEDUP_MAX,
  RESULT_PREVIEW_TOOLS,
  createCallHistory
};
