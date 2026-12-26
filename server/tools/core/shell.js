'use strict';

const fs = require('fs');
const { ScopeError, codedError } = require('../../security');
const { scopeAllowsShell } = require('../../auth/scopes');
const { normalizePresetSpec } = require('../../presets');
const { formatWrappedCommandOutputDetailed } = require('../shared/output');
const {
  formatDurationMs,
  buildExecSchemaProps,
  parseExecOptions,
  buildCompactOptsFromOptimizer,
  formatCommandRunResult
} = require('../shared/runner');
const { normalizeJobId } = require('../shared/job-store');

async function resolveShellCwdAsync(deps, rawCwd) {
  if (rawCwd === undefined || rawCwd === null || !String(rawCwd).trim()) {
    return { cwdAbs: deps.getProjectRoot(), cwdRel: '.' };
  }
  const trimmed = String(rawCwd).trim();
  const cwdAbs = deps.pathGuard.resolveInProject(trimmed);
  deps.pathGuard.assertNotSensitive(cwdAbs);
  let st;
  try {
    st = await fs.promises.stat(cwdAbs);
  } catch (err) {
    throw deps.fs.wrapFsErr(err, trimmed);
  }
  if (!st.isDirectory()) {
    throw codedError('VALIDATION_ERROR', `cwd is not a directory: ${trimmed}`);
  }
  return { cwdAbs, cwdRel: deps.pathGuard.relOf(cwdAbs) };
}

const tools = [
    {
      name: 'execute_command',

      friendlyName: "Execute Command",

      summary: "Run a shell command inside the project folder (requires Shell ON).",

      suggestProfileExecAlternatives: true,

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      return cmd ? `Ran Command: ${cmd}` : 'Ran Command';

      },
      category: 'Shell',
      description: 'Run a short-lived shell command in the project folder. For long-running tasks (builds, full tests, installs, servers), use background_job(action: "start") directly. Exceeding detach_after_ms auto-detaches to background_job (inspect via check_jobs, never re-run). Identical calls coalesce unless force: true.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', minLength: 1, description: 'Shell command string to run.' },
          cwd: { type: 'string', description: 'Working directory relative to project root or @alias root.' },
          shell: { type: 'string', enum: ['auto', 'powershell', 'cmd', 'sh', 'bash'], description: 'Shell override. On Windows, use "powershell" for pipes/quoting (uses ";" not "&&" on PS 5.1) or "cmd".' },
          ...buildExecSchemaProps({ minTimeoutMs: 1, includeDetach: true, subject: 'command' })
        },
        required: ['command']
      },
      shell: true,
      async run({ command, cwd, timeout_ms, detach_after_ms, shell, max_output_chars, force, raw_output }, ctx, deps) {
        if (!String(command).trim()) throw codedError('VALIDATION_ERROR', 'command must be a non-empty string');
        const optCfg = typeof deps.getOptimizerConfig === 'function' ? deps.getOptimizerConfig() : null;
        const defaultMaxOut = (optCfg && optCfg.budgetMode === 'economy') ? 10000 : 20000;
        const {
          timeoutMs: effTimeout,
          detachAfterMs: effDetach,
          maxOutputChars: effMaxOut,
          hasExplicitTimeout
        } = parseExecOptions({ timeout_ms, detach_after_ms, max_output_chars }, { minTimeoutMs: 1, defaultMaxOutputChars: defaultMaxOut });
        const { cwdAbs, cwdRel } = await resolveShellCwdAsync(deps, cwd);
        const cwdMeta = cwdRel && cwdRel !== '.' ? { cwd: cwdRel } : {};
        const r = await deps.runner.runCommand(command, effTimeout, effDetach, hasExplicitTimeout, {
          signal: ctx?.signal || null,
          shell: shell || 'auto',
          appendLiveOutput: ctx?.appendLiveOutput || null,
          onDetachedJob: ctx?.onDetachedJob || null,
          force: !!force,
          rawOutput: !!raw_output,
          cwd: cwdAbs,
          cwdRel
        });
        const ps51Hint = /not a valid statement separator in this version/i.test(r.output || '')
          ? '\n\n[Hint: Windows PowerShell 5.1 does not support "&&". Use ";" between statements (or "if ($?) { ... }"), or run with shell: "cmd".]'
          : '';
        return formatCommandRunResult(r, {
          subject: 'exact same command',
          detachSubject: 'Command',
          detachAfterMs: effDetach,
          maxOutputChars: effMaxOut,
          metaBase: { command, ...cwdMeta, shell: shell || 'auto' },
          outputSuffix: ps51Hint,
          redactSecrets: deps.redactSecrets,
          compactOpts: buildCompactOptsFromOptimizer(optCfg, { rawOutput: !!raw_output, usedRtk: !!r.usedRtk })
        });
      }
    },
    {
      name: 'background_job',

      friendlyName: "Background Job",

      summary: "Start or stop long-running background shell jobs.",

      shellExec: true,

      isPolicyHidden({ effReadOnly, effDisableShell, activeJobsCount, hasDetachable }) {
        if (effReadOnly) return true;
        return effDisableShell && activeJobsCount === 0 && !hasDetachable;
      },

      checkPolicy(args, { effReadOnly, effDisableShell, profile, authCtx, overrideProfile, buildReadOnlyErr, permittedProfileExecTools }) {
        const act = args.action;
        if ((act === 'start' || act === 'stop') && authCtx && authCtx.scopes && !scopeAllowsShell(authCtx.scopes)) {
          throw new ScopeError(
            'mcp:shell',
            `Insufficient OAuth scope for tool "background_job" action "${act}" (requires "mcp:shell", token has "${authCtx.scope || 'none'}")`
          );
        }
        if ((act === 'start' || act === 'stop') && effReadOnly) {
          throw buildReadOnlyErr();
        }
        if (act === 'start' && effDisableShell) {
          if (!overrideProfile && profile.shellPolicy === 'disabled') {
            const execAlt = permittedProfileExecTools(profile);
            const hint = execAlt.length ? ` Use ${execAlt.join(', ')} instead.` : '';
            throw codedError('PROFILE_BLOCKED', `Tool "background_job" action "start" is disabled by the active profile "${profile.name}".${hint}`);
          }
          throw codedError('SHELL_DISABLED', 'Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Ricogate MCP dashboard.');
        }
      },

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m) {
        const act = m.action || a.action || '';
        if (act === 'start') {
          const rawCmd = String(m.command ?? a.command ?? '').replace(/\s+/g, ' ').trim();
          const cmd = rawCmd.length > 70 ? rawCmd.slice(0, 69).trimEnd() + '…' : rawCmd;
          if (m.id) return `Started ${m.id}${cmd ? ': ' + cmd : ''}`;
          return `Started job${cmd ? ': ' + cmd : ''}`;
        }
        if (act === 'stop') {
          const stopId = m.id ?? a.id;
          const label = stopId !== undefined && stopId !== null && stopId !== ''
            ? (normalizeJobId(stopId) || String(stopId))
            : '(unknown)';
          return `Stopped ${label}`;
        }
        return `Background job${act ? ': ' + act : ''}`;
      },
      category: 'Shell',
      description: 'Start or stop long-running background shell jobs. Prefer action: "start" directly for any suspected long-running command (builds, full test suites, installs, dev servers, watchers; optional cwd) instead of calling execute_command and letting it auto-detach. Use action: "stop" (with id, e.g. 1 or "job#1") to terminate a running job. To list jobs or inspect status and output tail, use the read-only check_jobs tool.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'stop'], description: 'Operation to perform: start or stop.' },
          command: { type: 'string', minLength: 1, description: 'Shell command to launch (required when action="start").' },
          cwd: { type: 'string', description: 'Optional working directory relative to the project root or a mounted @alias root when action="start" (jail-checked).' },
          id: {
            oneOf: [
              { type: 'integer', minimum: 1 },
              { type: 'string', minLength: 1 }
            ],
            description: 'Job number or identifier such as 1 or "job#1" (required when action="stop").'
          },
          shell: { type: 'string', enum: ['auto', 'powershell', 'cmd', 'sh', 'bash'], description: 'Optional shell override when action="start".' },
          force: { type: 'boolean', description: 'When action="start", bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['action']
      },
      async run({ action, command, cwd, id, shell, force }, _ctx, deps) {
        if (action === 'start') {
          if (typeof command !== 'string' || !command.trim()) throw codedError('VALIDATION_ERROR', 'command must be a non-empty string for action="start"');
          const { cwdAbs, cwdRel } = await resolveShellCwdAsync(deps, cwd);
          const cwdMeta = cwdRel && cwdRel !== '.' ? { cwd: cwdRel } : {};
          const job = await deps.runner.startJob(command, shell || 'auto', { force: !!force, cwd: cwdAbs, cwdRel });
          if (job.coalesced) {
            const msg = job.id
              ? `[Coalesced: exact same command is already running as ${job.id} (pid ${job.pid}, started ${formatDurationMs(job.elapsedMs)} ago). Use check_jobs(id: "${job.id}") to inspect it, or pass force: true.]`
              : `[Coalesced: exact same command is already running (pid ${job.pid ?? 'unknown'}, started ${formatDurationMs(job.elapsedMs)} ago). Wait for it to finish or inspect check_jobs(), or pass force: true.]`;
            return {
              text: deps.redactSecrets(msg),
              meta: { action: 'start', ...cwdMeta, coalesced: true, id: job.id, pid: job.pid, command, shell: shell || 'auto' }
            };
          }
          const warnPrefix = job.overlapWarning ? `${job.overlapWarning}\n\n` : '';
          return { text: deps.redactSecrets(`${warnPrefix}Started ${job.id} (pid ${job.pid}): ${command}`), meta: { action: 'start', ...cwdMeta, id: job.id, pid: job.pid, command, shell: shell || 'auto' } };
        }
        if (action === 'stop') {
          const normId = normalizeJobId(id);
          if (!normId) throw codedError('VALIDATION_ERROR', 'id must be a positive job number (e.g. 1) or job identifier (e.g. "job#1") for action="stop"');
          const res = deps.runner.stopJob(normId);
          if (res.alreadyFinished) {
            return {
              text: `Job ${normId} already ${res.status}${res.exitCode != null ? ` (exit ${res.exitCode})` : ''}`,
              meta: { action: 'stop', id: normId, status: res.status, exitCode: res.exitCode, alreadyFinished: true }
            };
          }
          return { text: `Stopped ${normId}`, meta: { action: 'stop', id: normId } };
        }
        throw codedError('VALIDATION_ERROR', `Invalid action: ${action}. Use "start" or "stop" (use check_jobs to list or inspect jobs).`);
      }
    },
    {
      name: 'check_jobs',

      friendlyName: 'Check Background Jobs',

      summary: 'List background jobs or inspect a job\'s live status and output tail (read-only).',

      shellRead: true,

      isPolicyHidden({ effReadOnly, effDisableShell, activeJobsCount, hasDetachable }) {
        return activeJobsCount === 0 && !hasDetachable && (effReadOnly || effDisableShell);
      },

      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },

      formatSummary(a, m) {
        const rawId = m.id ?? a.id;
        const id = rawId !== undefined && rawId !== null && rawId !== ''
          ? (normalizeJobId(rawId) || String(rawId))
          : '';
        if (id) return `Checked job status for ${id}`;
        if (m.count === 0) return 'Listed jobs: 0 found';
        if (m.count != null) return `Listed jobs: ${m.count} found`;
        return 'Listed jobs';
      },
      category: 'Shell',
      description: 'Read-only background job inspector. Omit id to list active and recent jobs (pass active_only: true for running jobs only). Pass id (e.g. 1 or "job#1") to get instant status and output tail without blocking (wait_ms defaults to 0; optionally pass wait_ms up to 25000 ms to wait for exit, plus offset from log_offset for incremental output).',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            oneOf: [
              { type: 'integer', minimum: 1 },
              { type: 'string', minLength: 1 }
            ],
            description: 'Optional job number or identifier such as 1 or "job#1". Omit to list all jobs; pass to inspect status and output tail.'
          },
          wait_ms: { type: 'number', minimum: 0, maximum: 25000, description: 'When id is provided, optional milliseconds to wait for exit (0–25000; defaults to 0 for instant non-blocking status).' },
          offset: { type: 'integer', minimum: 0, description: 'When id is provided, optional character offset from a previous log_offset to read only newly appended output.' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'When id is provided, optional max output chars before diagnostic-preserving slicing (2000–60000, default 20000).' },
          active_only: { type: 'boolean', description: 'When listing jobs (no id), return only currently running jobs.' },
          raw_output: { type: 'boolean', description: 'Return uncompressed raw output (bypasses built-in compaction).' }
        }
      },
      async run({ id, wait_ms, offset, max_output_chars, active_only, raw_output } = {}, ctx, deps) {
        if (id !== undefined && id !== null) {
          const normId = normalizeJobId(id);
          if (!normId) {
            throw codedError('VALIDATION_ERROR', 'id must be a positive job number (e.g. 1) or job identifier (e.g. "job#1")');
          }
          if (wait_ms !== undefined && (!Number.isFinite(wait_ms) || wait_ms < 0 || wait_ms > 25000)) {
            throw codedError('VALIDATION_ERROR', 'wait_ms must be a number between 0 and 25000');
          }
          if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
            throw codedError('VALIDATION_ERROR', 'offset must be a non-negative integer');
          }
          if (max_output_chars !== undefined && (!Number.isInteger(max_output_chars) || max_output_chars < 2000 || max_output_chars > 60000)) {
            throw codedError('VALIDATION_ERROR', 'max_output_chars must be an integer between 2000 and 60000');
          }
          const job = deps.runner.jobs.get(normId);
          if (!job) throw codedError('UNKNOWN_JOB', `Unknown job: ${normId}`);
          const effWaitMs = wait_ms !== undefined ? wait_ms : 0;
          const optCfg = typeof deps.getOptimizerConfig === 'function' ? deps.getOptimizerConfig() : null;
          const defaultMaxOut = (optCfg && optCfg.budgetMode === 'economy') ? 10000 : 20000;
          const effMaxOut = max_output_chars !== undefined ? max_output_chars : defaultMaxOut;
          const waitStart = Date.now();
          let statusCoalesced = false;
          if (effWaitMs > 0 && job.status === 'running') {
            if (typeof deps.runner.waitForJobCoalesced === 'function') {
              const waiterKey = `${normId}:${offset ?? ''}:${effMaxOut}`;
              const w = await deps.runner.waitForJobCoalesced(normId, effWaitMs, waiterKey, ctx?.signal || null);
              statusCoalesced = !!(w && w.coalesced);
            } else if (typeof deps.runner.waitForJob === 'function') {
              await deps.runner.waitForJob(normId, effWaitMs, ctx?.signal || null);
            }
          }
          const waitedMs = effWaitMs > 0 ? (Date.now() - waitStart) : 0;
          const logOffsetBase = Number(job.logOffsetBase) || 0;
          const logEndOffset = logOffsetBase + job.log.length;
          const finLine = job.finishedAt ? `\nFinished: ${job.finishedAt}` : '';
          const cwdLine = job.cwdRel && job.cwdRel !== '.' ? `\nCwd: ${job.cwdRel}` : '';
          const offsetLine = `\nLog offset: ${logEndOffset}`;
          const header = deps.redactSecrets(`${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}${cwdLine}\nStarted: ${job.startedAt}${finLine}${offsetLine}\n\n`);
          let rawSlice = job.log;
          let emptyFallback = job.status === 'running' ? '(no output yet)' : '(no output)';
          let evictedNote = '';
          if (offset !== undefined) {
            if (offset < logOffsetBase) {
              evictedNote = `[note: ${logOffsetBase - offset} earlier char(s) were evicted from the 200 KB log buffer]\n`;
              rawSlice = job.log;
            } else {
              rawSlice = job.log.slice(Math.max(0, offset - logOffsetBase));
            }
            emptyFallback = '(no new output)';
          }
          const compactOpts = buildCompactOptsFromOptimizer(optCfg, { rawOutput: !!raw_output });
          const detailed = formatWrappedCommandOutputDetailed(header + evictedNote, rawSlice, effMaxOut, emptyFallback, deps.redactSecrets, compactOpts);
          const tokenSavings = (detailed.rawChars > detailed.compactedChars && detailed.compactor !== 'none')
            ? { rawChars: detailed.rawChars, sentChars: detailed.compactedChars, compactor: detailed.compactor }
            : null;
          return {
            text: detailed.text,
            meta: {
              action: 'status',
              id: job.id,
              status: job.status,
              exitCode: job.exitCode,
              startedAt: job.startedAt,
              finishedAt: job.finishedAt ?? null,
              log_offset: logEndOffset,
              ...(offset !== undefined ? { offset } : {}),
              ...(effWaitMs > 0 ? { waitedMs } : {}),
              ...(statusCoalesced ? { coalesced: true } : {}),
              ...(tokenSavings ? { _tokenSavings: tokenSavings } : {})
            }
          };
        }
        const allJobs = [...deps.runner.jobs.values()];
        const filtered = active_only ? allJobs.filter(j => j.status === 'running') : allJobs;
        const nowMs = Date.now();
        const lines = filtered.map(j => {
          const startMs = Date.parse(j.startedAt) || nowMs;
          const endMs = j.finishedAt ? (Date.parse(j.finishedAt) || nowMs) : nowMs;
          const dur = formatDurationMs(endMs - startMs);
          const parts = [j.status];
          if (j.exitCode !== null && j.exitCode !== undefined) parts.push(`exit ${j.exitCode}`);
          if (j.status === 'running' && j.pid) parts.push(`pid ${j.pid}`);
          if (j.startedAt) parts.push(`started ${j.startedAt}`);
          parts.push(j.status === 'running' ? `elapsed ${dur}` : `duration ${dur}`);
          return `${j.id} [${parts.join(', ')}] — ${deps.redactSecrets(j.command)}`;
        });
        return {
          text: lines.length ? lines.join('\n') : 'No jobs.',
          meta: { action: 'list', count: filtered.length, totalCount: allJobs.length, activeOnly: !!active_only }
        };
      }
    },
    {
      name: 'run_preset',

      friendlyName: "Run Allowlisted Preset",

      summary: "Run a human-allowlisted preset command from ~/.ricogate-mcp/config.json.",

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const name = m.name || a.name || '(unknown)';
      const ex = m.exitCode != null ? ` (exit ${m.exitCode})` : '';
      return `Ran preset: ${name}${ex}`;

      },
      category: 'Shell',
      description: 'Run a human-allowlisted preset command from ~/.ricogate-mcp/config.json (shell: false). Mandatory auto-detach: presets running past detach_after_ms (default 20s, max 25s) detach to background_job — inspect with check_jobs(id) instead of re-running. Identical duplicate calls coalesce automatically (pass force: true to bypass).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, description: 'Name of the allowlisted preset to run.' },
          ...buildExecSchemaProps({ minTimeoutMs: 1, includeDetach: true, subject: 'preset' })
        },
        required: ['name']
      },
      preset: true,
      isReadOnlyCall(args, { loadPresets }) {
        if (!args || typeof args !== 'object' || typeof args.name !== 'string') return false;
        const rawMap = loadPresets() || {};
        const rawEntry = rawMap[args.name.trim()];
        return !!(rawEntry && normalizePresetSpec(rawEntry).readOnly);
      },
      isPolicyHidden({ visiblePresets }) {
        return visiblePresets.length === 0;
      },
      formatDescription(baseDesc, { visiblePresets, formatPresetsListForDescription }) {
        return `${baseDesc} Available presets: ${formatPresetsListForDescription(visiblePresets)}.`;
      },
      async run({ name, timeout_ms, detach_after_ms, max_output_chars, force, raw_output }, ctx, deps) {
        if (!String(name).trim()) throw codedError('VALIDATION_ERROR', 'name must be a non-empty string');
        const optCfg = typeof deps.getOptimizerConfig === 'function' ? deps.getOptimizerConfig() : null;
        const defaultMaxOut = (optCfg && optCfg.budgetMode === 'economy') ? 10000 : 20000;
        const {
          timeoutMs: effTimeout,
          detachAfterMs: effDetach,
          maxOutputChars: effMaxOut,
          hasExplicitTimeout
        } = parseExecOptions({ timeout_ms, detach_after_ms, max_output_chars }, { minTimeoutMs: 1, defaultMaxOutputChars: defaultMaxOut });
        const r = await deps.runner.runPreset(String(name), effTimeout, effDetach, hasExplicitTimeout, {
          signal: ctx?.signal || null,
          appendLiveOutput: ctx?.appendLiveOutput || null,
          onDetachedJob: ctx?.onDetachedJob || null,
          force: !!force,
          rawOutput: !!raw_output
        });
        const extraMeta = {
          ...(r.presetCwd ? { cwd: r.presetCwd } : {}),
          ...(r.presetReadOnly ? { readOnly: true } : {})
        };
        return formatCommandRunResult(r, {
          subject: `preset "${name}"`,
          detachSubject: `Preset "${name}"`,
          detachAfterMs: effDetach,
          maxOutputChars: effMaxOut,
          metaBase: { name, ...extraMeta },
          redactSecrets: deps.redactSecrets,
          compactOpts: buildCompactOptsFromOptimizer(optCfg, { rawOutput: !!raw_output, usedRtk: !!r.usedRtk })
        });
      }
    },
];

module.exports = { tools };
