'use strict';

const { execFile } = require('child_process');
const { buildSafeChildEnv } = require('../security');

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildWindowsToastScript(title, body) {
  const xmlTitle = escapeXml(String(title || 'Ricogate MCP').slice(0, 120));
  const xmlBody = escapeXml(String(body || '').slice(0, 240));
  return [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
    `$xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1">${xmlTitle}</text><text id="2">${xmlBody}</text></binding></visual></toast>')`,
    `$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)`,
    `$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)`
  ].join('; ');
}

function createOsNotifier({
  enabled = true,
  hasActiveDashboardClient = () => false,
  execFileFn = execFile,
  platform = process.platform,
  now = Date.now,
  dedupTtlMs = 60_000
} = {}) {
  const recentKeys = new Map();

  function prune(ts) {
    for (const [k, exp] of recentKeys.entries()) {
      if (exp <= ts) recentKeys.delete(k);
    }
    while (recentKeys.size > 128) {
      const oldest = recentKeys.keys().next().value;
      if (oldest === undefined) break;
      recentKeys.delete(oldest);
    }
  }

  function notifyIfDashboardClosed({ key, title, body } = {}) {
    if (!enabled) return false;
    if (platform !== 'win32') return false;
    try {
      if (typeof hasActiveDashboardClient === 'function' && hasActiveDashboardClient()) {
        return false;
      }
    } catch {}
    const ts = now();
    prune(ts);
    const dedupKey = String(key || `${title || ''}:${body || ''}`);
    if (recentKeys.has(dedupKey)) return false;
    recentKeys.set(dedupKey, ts + dedupTtlMs);

    const script = buildWindowsToastScript(title, body);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
      execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        { shell: false, windowsHide: true, timeout: 6000, env: buildSafeChildEnv() },
        () => {}
      );
      return true;
    } catch {
      return false;
    }
  }

  return {
    notifyIfDashboardClosed
  };
}

module.exports = {
  escapeXml,
  buildWindowsToastScript,
  createOsNotifier
};
