'use strict';

const MAX_FOOTPRINT_SESSIONS = 40;
const MAX_TOP_TOOLS = 25;

function estimateTokens(val) {
  if (val === undefined || val === null) return 0;
  let str;
  if (typeof val === 'string') {
    str = val;
  } else {
    try {
      str = JSON.stringify(val);
    } catch {
      str = String(val);
    }
  }
  if (!str) return 0;
  return Math.ceil(Buffer.byteLength(str, 'utf8') / 4);
}

function detectProviderFromMeta(clientName, userAgent) {
  const s = `${clientName || ''} ${userAgent || ''}`;
  if (/gemini|bard|google-?ai|aistudio|makersuite|antigravity/i.test(s)) return 'gemini';
  if (/claude|anthropic/i.test(s)) return 'claude';
  if (/chatgpt|openai|codex/i.test(s)) return 'openai';
  if (/cursor/i.test(s)) return 'cursor';
  if (/vs\s*code|visual studio code|copilot/i.test(s)) return 'vscode';
  if (/windsurf|codeium/i.test(s)) return 'windsurf';
  return 'mcp';
}

function buildTopTools(byToolMap, totalToolTokens) {
  const denom = Math.max(1, Number(totalToolTokens) || 0);
  const rows = [];
  for (const [tool, m] of byToolMap.entries()) {
    const total = (m.reqTokens || 0) + (m.resTokens || 0);
    rows.push({
      tool,
      calls: m.calls || 0,
      reqTokens: m.reqTokens || 0,
      resTokens: m.resTokens || 0,
      totalTokens: total,
      maxResTokens: m.maxResTokens || 0,
      sharePct: Math.round((total / denom) * 1000) / 10
    });
  }
  rows.sort((a, b) => (b.totalTokens - a.totalTokens) || (b.calls - a.calls) || a.tool.localeCompare(b.tool));
  return rows.slice(0, MAX_TOP_TOOLS);
}

function createContextFootprint({ scheduleDashboardPush = () => {}, now = Date.now } = {}) {
  const sessions = new Map();

  function normalizeSessionKey(sessionId) {
    const s = typeof sessionId === 'string' ? sessionId.trim() : '';
    return s || 'stateless';
  }

  function pruneSessions(activeSet = null) {
    while (sessions.size > MAX_FOOTPRINT_SESSIONS) {
      let evictKey = null;
      let oldestTs = Infinity;
      for (const [k, s] of sessions.entries()) {
        if (activeSet && activeSet.has(k)) continue;
        if (s.lastActivityAt < oldestTs) {
          oldestTs = s.lastActivityAt;
          evictKey = k;
        }
      }
      if (!evictKey) {
        evictKey = sessions.keys().next().value;
      }
      if (!evictKey) break;
      sessions.delete(evictKey);
    }
  }

  function getOrCreateSession(sessionId, meta = {}) {
    const key = normalizeSessionKey(sessionId);
    const ts = now();
    let s = sessions.get(key);
    if (!s) {
      s = {
        key,
        shortId: key === 'stateless' ? 'direct' : key.slice(0, 8),
        clientName: '',
        userAgent: '',
        provider: 'mcp',
        startedAt: ts,
        lastActivityAt: ts,
        initTokens: 0,
        toolsListTokens: 0,
        latestToolsListTokens: 0,
        toolsListCount: 0,
        toolRequestTokens: 0,
        toolResponseTokens: 0,
        toolCallCount: 0,
        promptsResourcesTokens: 0,
        byTool: new Map()
      };
      sessions.set(key, s);
      pruneSessions();
    }
    s.lastActivityAt = ts;
    if (meta && typeof meta === 'object') {
      if (meta.clientName && !s.clientName) s.clientName = String(meta.clientName).slice(0, 80);
      if (meta.userAgent && !s.userAgent) s.userAgent = String(meta.userAgent).slice(0, 200);
      if (meta.provider) {
        s.provider = String(meta.provider);
      } else if (s.provider === 'mcp' && (s.clientName || s.userAgent)) {
        s.provider = detectProviderFromMeta(s.clientName, s.userAgent);
      }
    }
    return s;
  }

  function recordInitialize(sessionId, meta = {}, resultObj = null) {
    const s = getOrCreateSession(sessionId, meta);
    const tok = estimateTokens(resultObj);
    s.initTokens += tok;
    scheduleDashboardPush('footprint');
    return tok;
  }

  function recordToolsList(sessionId, toolsArray, meta = {}) {
    const s = getOrCreateSession(sessionId, meta);
    const tok = estimateTokens({ tools: Array.isArray(toolsArray) ? toolsArray : [] });
    s.latestToolsListTokens = tok;
    s.toolsListTokens += tok;
    s.toolsListCount += 1;
    scheduleDashboardPush('footprint');
    return tok;
  }

  function recordToolCall(sessionId, toolName, argsObj, resultText, isError = false, meta = {}) {
    const name = String(toolName || '(unknown)');
    const s = getOrCreateSession(sessionId, meta);
    const reqTokens = estimateTokens({ name, arguments: argsObj ?? {} });
    const resTokens = estimateTokens(resultText ?? '');
    s.toolCallCount += 1;
    s.toolRequestTokens += reqTokens;
    s.toolResponseTokens += resTokens;
    let tm = s.byTool.get(name);
    if (!tm) {
      tm = { calls: 0, reqTokens: 0, resTokens: 0, maxResTokens: 0 };
      s.byTool.set(name, tm);
    }
    tm.calls += 1;
    tm.reqTokens += reqTokens;
    tm.resTokens += resTokens;
    if (resTokens > tm.maxResTokens) tm.maxResTokens = resTokens;
    scheduleDashboardPush('footprint');
    return { reqTokens, resTokens, isError: !!isError };
  }

  function recordOtherPayload(sessionId, _kind, reqObj, resObj, meta = {}) {
    const s = getOrCreateSession(sessionId, meta);
    const tok = estimateTokens(reqObj) + estimateTokens(resObj);
    s.promptsResourcesTokens += tok;
    scheduleDashboardPush('footprint');
    return tok;
  }

  function getSnapshot(activeSessionIds = null) {
    const activeSet = activeSessionIds instanceof Set
      ? activeSessionIds
      : new Set(Array.isArray(activeSessionIds) ? activeSessionIds : []);
    const aggByTool = new Map();
    let aggInit = 0;
    let aggToolsList = 0;
    let aggLatestToolsList = 0;
    let aggToolsListCount = 0;
    let aggToolReq = 0;
    let aggToolRes = 0;
    let aggToolCalls = 0;
    let aggPromptsRes = 0;

    const sessionList = [];
    for (const s of sessions.values()) {
      const toolTotal = s.toolRequestTokens + s.toolResponseTokens;
      const total = s.initTokens + s.toolsListTokens + toolTotal + s.promptsResourcesTokens;
      aggInit += s.initTokens;
      aggToolsList += s.toolsListTokens;
      if (s.latestToolsListTokens > aggLatestToolsList) aggLatestToolsList = s.latestToolsListTokens;
      aggToolsListCount += s.toolsListCount;
      aggToolReq += s.toolRequestTokens;
      aggToolRes += s.toolResponseTokens;
      aggToolCalls += s.toolCallCount;
      aggPromptsRes += s.promptsResourcesTokens;

      for (const [tool, m] of s.byTool.entries()) {
        let am = aggByTool.get(tool);
        if (!am) {
          am = { calls: 0, reqTokens: 0, resTokens: 0, maxResTokens: 0 };
          aggByTool.set(tool, am);
        }
        am.calls += m.calls;
        am.reqTokens += m.reqTokens;
        am.resTokens += m.resTokens;
        if (m.maxResTokens > am.maxResTokens) am.maxResTokens = m.maxResTokens;
      }

      sessionList.push({
        sessionId: s.key,
        shortId: s.shortId,
        clientName: s.clientName || '',
        provider: s.provider || 'mcp',
        active: activeSet.has(s.key),
        startedAt: new Date(s.startedAt).toISOString(),
        lastActivityAt: new Date(s.lastActivityAt).toISOString(),
        totalTokens: total,
        initTokens: s.initTokens,
        toolsListTokens: s.toolsListTokens,
        latestToolsListTokens: s.latestToolsListTokens,
        toolsListCount: s.toolsListCount,
        toolRequestTokens: s.toolRequestTokens,
        toolResponseTokens: s.toolResponseTokens,
        toolCallCount: s.toolCallCount,
        promptsResourcesTokens: s.promptsResourcesTokens,
        topTools: buildTopTools(s.byTool, toolTotal)
      });
    }

    sessionList.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0);
    });

    const aggToolTotal = aggToolReq + aggToolRes;
    const aggTotal = aggInit + aggToolsList + aggToolTotal + aggPromptsRes;

    return {
      aggregate: {
        totalTokens: aggTotal,
        initTokens: aggInit,
        toolsListTokens: aggToolsList,
        latestToolsListTokens: aggLatestToolsList,
        toolsListCount: aggToolsListCount,
        toolRequestTokens: aggToolReq,
        toolResponseTokens: aggToolRes,
        toolCallCount: aggToolCalls,
        promptsResourcesTokens: aggPromptsRes,
        topTools: buildTopTools(aggByTool, aggToolTotal)
      },
      sessions: sessionList
    };
  }

  function reset() {
    sessions.clear();
  }

  return {
    recordInitialize,
    recordToolsList,
    recordToolCall,
    recordOtherPayload,
    getSnapshot,
    reset
  };
}

module.exports = {
  MAX_FOOTPRINT_SESSIONS,
  estimateTokens,
  createContextFootprint
};
