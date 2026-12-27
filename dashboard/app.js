'use strict';

// Node CommonJS facade for dashboard unit tests (require('../../dashboard/app.js')).
// In the browser, server/index.js serves the ordered classic scripts listed in
// dashboard/js/manifest.js (both concatenated at /dashboard/app.js and individually
// under /dashboard/js/*). Evaluating the manifest inside an isolated IIFE via
// vm.runInThisContext keeps host-realm Array/Object prototypes intact for
// node:assert/strict deepEqual checks without polluting globalThis.
if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const { resolveDashboardScriptEntries } = require('./js/manifest');

  const EXPORT_NAMES = [
    'TOOL_ICON_CAT',
    'TOOL_ICONS',
    'toolIconSvg',
    'classifyFileType',
    'fileTypeIconSvg',
    'tunnelProviderIconSvg',
    'detectClientProviderId',
    'clientProviderIconSvg',
    'renderAppDropdownHtml',
    'syncAppDropdownUi',
    'spinnerIconSvg',
    'formatCallTime',
    'formatCallTimeHtml',
    'timeAgo',
    'formatDurationShort',
    'formatCallMetaChipHtml',
    'formatCallTableSummaryHtml',
    'formatDetachedJobLabel',
    'formatBatchRowHeadHtml',
    'formatBatchStepSublineHtml',
    'renderBatchCallCellHtml',
    'getCommandFinishShimmer',
    'getJobFinishShimmer',
    'getDisableShellControlState',
    'getReadOnlyControlState',
    'validateCliPromptPatternClient',
    'formatOAuthCountdown',
    'filterToolsList',
    'matchesSearchQuery',
    'matchesToolSearch',
    'isToolLockedOff',
    'renderToolList',
    'showToolHoverCard',
    'shouldShowRawJsonArgs',
    'getPreferredDiffMode',
    'setPreferredDiffMode',
    'computeInlineDiffHtml',
    'computeLineDiff',
    'parseUnifiedGitDiff',
    'renderGitDiffResult',
    'renderDiffBlock',
    'parseBatchStepOutputs',
    'mergeLiveBatchSteps',
    'getBatchStepRevertState',
    'renderStructuredArgs',
    'renderToolResult',
    'isToolResultSuppressed',
    'renderTechnicalDetailsFooter',
    'renderTechnicalDetailsPanel',
    'detailMetaGrid',
    'textareaRowMarkup',
    'filterRecentCalls',
    'expandBatchReadFeedCalls',
    'formatAuditLogMarkdown',
    'parsePresetCommand',
    'isPresetShellBinary',
    'computeDisplayedEndpoint',
    'computeGlobalTunnelRowState',
    'computeDashboardTitle',
    'sanitizeMountAlias',
    'renderReleaseNotesMarkdown',
    'stableStringify',
    'generateCustomProfileId',
    'maskTokenDisplay',
    'DASHBOARD_THEMES',
    'normalizeThemeId',
    'getThemeMeta',
    'getNextThemeId',
    'buildFaviconDataUrl',
    'applyTheme',
    'rotateTheme',
    'initTheme',
    'sortToolEfficiencyRows',
    'sortChangedFilesAlphabetically',
    'groupChangedFilesByRoot',
    'formatCompactTokens',
    'normalizeWorkspaceTabId',
    'TOOL_CALLS_SECTIONS',
    'coerceDispatchParamValue',
    'buildDispatchArgsFromForm',
    'getDispatchToolLockInfo',
    'getConnectorHeadsUpContent',
    'renderConnectorHeadsUpMarkdown',
    'setBackendSection',
    'setBackendOptimizerScope',
    'formatRtkStatusBadge',
    'renderBackendOptimizerPanel'
  ];

  const combined = resolveDashboardScriptEntries()
    .map(entry => `/* === ${entry.label} === */\n${fs.readFileSync(entry.filePath, 'utf8')}`)
    .join('\n\n');

  const wrapper = `(function(){\n${combined}\nreturn { ${EXPORT_NAMES.join(', ')} };\n})()`;
  module.exports = vm.runInThisContext(wrapper, { filename: __filename });
}
