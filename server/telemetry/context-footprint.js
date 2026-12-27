'use strict';

const MAX_FOOTPRINT_SESSIONS = 40;
const MAX_TOP_TOOLS = 25;
const DEFAULT_CHAT_IDLE_GAP_MS = 15 * 60 * 1000;
const SAVINGS_SOURCE_KEYS = ['rtk', 'builtin', 'webClean', 'gitCompact', 'findGroup', 'readFold', 'rereadDedup'];

function isOrientationToolCall(toolName, argsObj) {
  if (toolName === 'project_summary') return true;
  if (toolName === 'read_files' && argsObj && typeof argsObj === 'object') {
    const candidates = [];
    if (typeof argsObj.path === 'string') candidates.push(argsObj.path);
    if (Array.isArray(argsObj.paths)) {
      for (const p of argsObj.paths) if (typeof p === 'string') candidates.push(p);
    }
    if (Array.isArray(argsObj.ranges)) {
      for (const r of argsObj.ranges) if (r && typeof r.path === 'string') candidates.push(r.path);
    }
    return candidates.some(p => /(?:^|[\\/])AGENTS\.md$/i.test(p.trim()));
  }
  return false;
}

function emptySavingsBySource() {
  return {
    rtk: 0,
    builtin: 0,
    webClean: 0,
    gitCompact: 0,
    findGroup: 0,
    readFold: 0,
    rereadDedup: 0
  };
}

function buildFootprintAdvisories({ initTokens, latestToolsListTokens, maxSingleResTokens }) {
  const advisories = [];
  if (initTokens > 2000) {
    advisories.push({
      id: 'init_bloat',
      level: 'info',
      message: `Initialize payload is ~${initTokens.toLocaleString('en-US')} tokens (consider setting AGENTS.md mode to Pointer).`
    });
  }
  if (latestToolsListTokens > 5500) {
    advisories.push({
      id: 'tools_list_bloat',
      level: 'info',
      message: `tools/list schema is ~${latestToolsListTokens.toLocaleString('en-US')} tokens/turn (try Economy mode in Backend → Optimizer or disable unused tools).`
    });
  }
  if (maxSingleResTokens > 4000) {
    advisories.push({
      id: 'large_tool_call',
      level: 'info',
      message: `A single tool response exceeded ${maxSingleResTokens.toLocaleString('en-US')} tokens (use ranges/symbol/skeleton reads or enable Economy mode).`
    });
  }
  return advisories;
}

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

function createContextFootprint({ scheduleDashboardPush = () => {}, now = Date.now, chatIdleGapMs = DEFAULT_CHAT_IDLE_GAP_MS } = {}) {
  const sessions = new Map();
  const segmentCounters = new Map();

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

  function archiveSessionSegment(key) {
    const existing = sessions.get(key);
    if (!existing || existing.archivedSegment) return null;
    const hasUsage = existing.toolCallCount > 0
      || existing.initTokens > 0
      || existing.toolsListTokens > 0
      || existing.promptsResourcesTokens > 0;
    if (!hasUsage) return null;
    const nextIdx = (segmentCounters.get(key) || 0) + 1;
    segmentCounters.set(key, nextIdx);
    const archivedKey = `${key}#chat${nextIdx}`;
    sessions.delete(key);
    sessions.set(archivedKey, {
      ...existing,
      key: archivedKey,
      shortId: `${existing.shortId}#${nextIdx}`,
      archivedSegment: true
    });
    pruneSessions();
    return { archivedKey, prevMeta: { clientName: existing.clientName, userAgent: existing.userAgent, provider: existing.provider } };
  }

  function maybeRotateChatSegment(sessionId, { forceOnActivity = false, orientation = false } = {}) {
    const key = normalizeSessionKey(sessionId);
    const existing = sessions.get(key);
    if (!existing || existing.archivedSegment || existing.toolCallCount <= 0) return null;
    const idleMs = Math.max(0, now() - (existing.lastActivityAt || 0));
    if (forceOnActivity || (idleMs >= chatIdleGapMs && orientation)) {
      return archiveSessionSegment(key);
    }
    return null;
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
        archivedSegment: false,
        startedAt: ts,
        lastActivityAt: ts,
        initTokens: 0,
        toolsListTokens: 0,
        latestToolsListTokens: 0,
        toolsListCount: 0,
        toolRequestTokens: 0,
        toolResponseTokens: 0,
        rawToolResponseTokens: 0,
        savedTokens: 0,
        maxSingleResTokens: 0,
        savingsBySource: emptySavingsBySource(),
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
    const rotated = maybeRotateChatSegment(sessionId, { forceOnActivity: true });
    const effectiveMeta = rotated ? { ...rotated.prevMeta, ...meta } : meta;
    const s = getOrCreateSession(sessionId, effectiveMeta);
    const tok = estimateTokens(resultObj);
    s.initTokens += tok;
    scheduleDashboardPush('footprint');
    return tok;
  }

  function recordToolsList(sessionId, toolsArray, meta = {}) {
    const rotated = maybeRotateChatSegment(sessionId, { orientation: true });
    const effectiveMeta = rotated ? { ...rotated.prevMeta, ...meta } : meta;
    const s = getOrCreateSession(sessionId, effectiveMeta);
    const tok = estimateTokens({ tools: Array.isArray(toolsArray) ? toolsArray : [] });
    s.latestToolsListTokens = tok;
    s.toolsListTokens += tok;
    s.toolsListCount += 1;
    scheduleDashboardPush('footprint');
    return tok;
  }

  function recordToolCall(sessionId, toolName, argsObj, resultText, isError = false, meta = {}, savingsInfo = null) {
    const name = String(toolName || '(unknown)');
    const rotated = maybeRotateChatSegment(sessionId, { orientation: isOrientationToolCall(name, argsObj) });
    const effectiveMeta = rotated ? { ...rotated.prevMeta, ...meta } : meta;
    const s = getOrCreateSession(sessionId, effectiveMeta);
    const reqTokens = estimateTokens({ name, arguments: argsObj ?? {} });
    const resTokens = estimateTokens(resultText ?? '');
    let deltaSaved = 0;
    let sourceKey = '';
    if (savingsInfo && typeof savingsInfo === 'object') {
      const rawChars = Number(savingsInfo.rawChars) || 0;
      const sentChars = Number(savingsInfo.sentChars) || 0;
      const explicitSavedTokens = Number(savingsInfo.savedTokens) || 0;
      if (explicitSavedTokens > 0) {
        deltaSaved = Math.floor(explicitSavedTokens);
      } else if (rawChars > sentChars) {
        deltaSaved = Math.ceil((rawChars - sentChars) / 4);
      }
      const c = String(savingsInfo.compactor || '').trim();
      if (SAVINGS_SOURCE_KEYS.includes(c)) sourceKey = c;
      else if (deltaSaved > 0) sourceKey = 'builtin';
    }
    s.toolCallCount += 1;
    s.toolRequestTokens += reqTokens;
    s.toolResponseTokens += resTokens;
    s.rawToolResponseTokens += resTokens + deltaSaved;
    if (resTokens > s.maxSingleResTokens) s.maxSingleResTokens = resTokens;
    if (deltaSaved > 0) {
      s.savedTokens += deltaSaved;
      if (sourceKey && s.savingsBySource[sourceKey] !== undefined) {
        s.savingsBySource[sourceKey] += deltaSaved;
      }
    }
    let tm = s.byTool.get(name);
    if (!tm) {
      tm = { calls: 0, reqTokens: 0, resTokens: 0, maxResTokens: 0, savedTokens: 0 };
      s.byTool.set(name, tm);
    }
    tm.calls += 1;
    tm.reqTokens += reqTokens;
    tm.resTokens += resTokens;
    tm.savedTokens += deltaSaved;
    if (resTokens > tm.maxResTokens) tm.maxResTokens = resTokens;
    scheduleDashboardPush('footprint');
    return { reqTokens, resTokens, savedTokens: deltaSaved, isError: !!isError };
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
    let aggRawToolRes = 0;
    let aggSaved = 0;
    let aggMaxSingleRes = 0;
    const aggSavingsBySource = emptySavingsBySource();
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
      aggRawToolRes += s.rawToolResponseTokens;
      aggSaved += s.savedTokens;
      if (s.maxSingleResTokens > aggMaxSingleRes) aggMaxSingleRes = s.maxSingleResTokens;
      for (const k of SAVINGS_SOURCE_KEYS) {
        aggSavingsBySource[k] += s.savingsBySource[k] || 0;
      }
      aggToolCalls += s.toolCallCount;
      aggPromptsRes += s.promptsResourcesTokens;

      for (const [tool, m] of s.byTool.entries()) {
        let am = aggByTool.get(tool);
        if (!am) {
          am = { calls: 0, reqTokens: 0, resTokens: 0, maxResTokens: 0, savedTokens: 0 };
          aggByTool.set(tool, am);
        }
        am.calls += m.calls;
        am.reqTokens += m.reqTokens;
        am.resTokens += m.resTokens;
        am.savedTokens += m.savedTokens || 0;
        if (m.maxResTokens > am.maxResTokens) am.maxResTokens = m.maxResTokens;
      }

      const sessSavingsPct = s.rawToolResponseTokens > 0
        ? Math.round((s.savedTokens / s.rawToolResponseTokens) * 1000) / 10
        : 0;

      sessionList.push({
        sessionId: s.key,
        shortId: s.shortId,
        clientName: s.clientName || '',
        provider: s.provider || 'mcp',
        active: !s.archivedSegment && activeSet.has(s.key),
        archivedSegment: !!s.archivedSegment,
        startedAt: new Date(s.startedAt).toISOString(),
        lastActivityAt: new Date(s.lastActivityAt).toISOString(),
        totalTokens: total,
        initTokens: s.initTokens,
        toolsListTokens: s.toolsListTokens,
        latestToolsListTokens: s.latestToolsListTokens,
        toolsListCount: s.toolsListCount,
        toolRequestTokens: s.toolRequestTokens,
        toolResponseTokens: s.toolResponseTokens,
        rawToolResponseTokens: s.rawToolResponseTokens,
        savedTokens: s.savedTokens,
        savingsPct: sessSavingsPct,
        savingsBySource: { ...s.savingsBySource },
        toolCallCount: s.toolCallCount,
        promptsResourcesTokens: s.promptsResourcesTokens,
        advisories: buildFootprintAdvisories({
          initTokens: s.initTokens,
          latestToolsListTokens: s.latestToolsListTokens,
          maxSingleResTokens: s.maxSingleResTokens
        }),
        topTools: buildTopTools(s.byTool, toolTotal)
      });
    }

    sessionList.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0);
    });

    const aggToolTotal = aggToolReq + aggToolRes;
    const aggTotal = aggInit + aggToolsList + aggToolTotal + aggPromptsRes;
    const aggSavingsPct = aggRawToolRes > 0
      ? Math.round((aggSaved / aggRawToolRes) * 1000) / 10
      : 0;

    return {
      latestSessionId: sessionList.length > 0 ? sessionList[0].sessionId : '',
      aggregate: {
        totalTokens: aggTotal,
        initTokens: aggInit,
        toolsListTokens: aggToolsList,
        latestToolsListTokens: aggLatestToolsList,
        toolsListCount: aggToolsListCount,
        toolRequestTokens: aggToolReq,
        toolResponseTokens: aggToolRes,
        rawToolResponseTokens: aggRawToolRes,
        savedTokens: aggSaved,
        savingsPct: aggSavingsPct,
        savingsBySource: aggSavingsBySource,
        toolCallCount: aggToolCalls,
        promptsResourcesTokens: aggPromptsRes,
        advisories: buildFootprintAdvisories({
          initTokens: aggInit,
          latestToolsListTokens: aggLatestToolsList,
          maxSingleResTokens: aggMaxSingleRes
        }),
        topTools: buildTopTools(aggByTool, aggToolTotal)
      },
      sessions: sessionList
    };
  }

  function startNewChatSegment(sessionId = null) {
    let targetKey = '';
    if (typeof sessionId === 'string' && sessionId.trim() && sessionId !== 'latest' && sessionId !== 'all') {
      targetKey = sessionId.trim();
    } else {
      let bestTs = -1;
      for (const [k, s] of sessions.entries()) {
        if (s.archivedSegment) continue;
        if ((s.lastActivityAt || 0) >= bestTs) {
          bestTs = s.lastActivityAt || 0;
          targetKey = k;
        }
      }
    }
    if (!targetKey) return { reset: false, archivedKey: '' };
    const res = archiveSessionSegment(targetKey);
    if (!res) return { reset: false, archivedKey: '' };
    scheduleDashboardPush('footprint');
    return { reset: true, archivedKey: res.archivedKey, sessionId: targetKey };
  }

  function reset() {
    sessions.clear();
    segmentCounters.clear();
  }

  return {
    recordInitialize,
    recordToolsList,
    recordToolCall,
    recordOtherPayload,
    startNewChatSegment,
    getSnapshot,
    reset
  };
}

module.exports = {
  MAX_FOOTPRINT_SESSIONS,
  estimateTokens,
  createContextFootprint
};
