'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const { buildSafeChildEnv, codedError } = require('../../security');
const { normalizePresetSpec } = require('../../presets');
const { stripAnsi, formatWrappedCommandOutputDetailed } = require('./output');
const {
  resolveRtkBinaryAsync,
  tryWrapArgvWithRtk,
  tryRewriteShellCommandWithRtkAsync
} = require('../../backends/rtk');
const {
  MIN_DETACH_AFTER_MS,
  MAX_DETACH_AFTER_MS,
  DEFAULT_DETACH_AFTER_MS,
  clampDetachAfterMs,
  sleepAbortable,
  formatDurationMs,
  killProcessTree
} = require('./process-primitives');
const {
  isRegularFileAsync,
  findSystemBinaryAsync,
  resolveShellCommandAsync,
  resolveWin32PresetSpawn,
  resolveProfileBinary
} = require('./process-resolver');
const { MAX_FINISHED_JOBS, MAX_RUNNING_JOBS, normalizeJobId, createJobStore } = require('./job-store');
const { normalizeShellCmd, canonKeyPath, createRunCoalescer } = require('./run-coalescer');

function buildExecSchemaProps({ minTimeoutMs = 1000, includeDetach = true, subject = 'command' } = {}) {
  const props = {
    timeout_ms: {
      type: 'number',
      minimum: minTimeoutMs,
      maximum: 600000,
      description: `Hard timeout in ms (${minTimeoutMs}–600000, default 120000).`
    }
  };
  if (includeDetach) {
    props.detach_after_ms = {
      type: 'number',
      minimum: MIN_DETACH_AFTER_MS,
      maximum: MAX_DETACH_AFTER_MS,
      description: `Ms before auto-detaching slow ${subject} to background_job (${MIN_DETACH_AFTER_MS}–${MAX_DETACH_AFTER_MS}, default ${DEFAULT_DETACH_AFTER_MS}).`
    };
  }
  props.max_output_chars = {
    type: 'integer',
    minimum: 2000,
    maximum: 60000,
    description: 'Max output chars (2000–60000, default 20000).'
  };
  props.force = {
    type: 'boolean',
    description: 'Bypass duplicate-command coalescing.'
  };
  props.raw_output = {
    type: 'boolean',
    description: 'Return uncompressed raw output (bypasses built-in compaction and RTK).'
  };
  return props;
}

function parseExecOptions(
  { timeout_ms, detach_after_ms, max_output_chars } = {},
  { minTimeoutMs = 1, defaultTimeoutMs = 120000, defaultMaxOutputChars = 20000, clamp = false } = {}
) {
  if (clamp) {
    return {
      timeoutMs: timeout_ms !== undefined ? Math.min(Math.max(minTimeoutMs, Number(timeout_ms) || defaultTimeoutMs), 600000) : defaultTimeoutMs,
      detachAfterMs: clampDetachAfterMs(detach_after_ms),
      maxOutputChars: max_output_chars !== undefined ? Math.min(Math.max(2000, Number(max_output_chars) || defaultMaxOutputChars), 60000) : defaultMaxOutputChars,
      hasExplicitTimeout: timeout_ms !== undefined
    };
  }
  if (timeout_ms !== undefined && (!Number.isFinite(timeout_ms) || timeout_ms < minTimeoutMs || timeout_ms > 600000)) {
    throw codedError('VALIDATION_ERROR', `timeout_ms must be a number between ${minTimeoutMs} and 600000`);
  }
  if (detach_after_ms !== undefined && (!Number.isFinite(detach_after_ms) || detach_after_ms < MIN_DETACH_AFTER_MS || detach_after_ms > MAX_DETACH_AFTER_MS)) {
    throw codedError('VALIDATION_ERROR', `detach_after_ms must be a number between ${MIN_DETACH_AFTER_MS} and ${MAX_DETACH_AFTER_MS} (cannot be disabled)`);
  }
  if (max_output_chars !== undefined && (!Number.isInteger(max_output_chars) || max_output_chars < 2000 || max_output_chars > 60000)) {
    throw codedError('VALIDATION_ERROR', 'max_output_chars must be an integer between 2000 and 60000');
  }
  return {
    timeoutMs: timeout_ms !== undefined ? timeout_ms : defaultTimeoutMs,
    detachAfterMs: clampDetachAfterMs(detach_after_ms),
    maxOutputChars: max_output_chars !== undefined ? max_output_chars : defaultMaxOutputChars,
    hasExplicitTimeout: timeout_ms !== undefined
  };
}

function buildCompactOptsFromOptimizer(optCfg, { rawOutput = false, usedRtk = false } = {}) {
  if (rawOutput) return false;
  if (!optCfg || typeof optCfg !== 'object') {
    return usedRtk ? { enabled: true, skipSemantic: true } : { enabled: true };
  }
  const b = optCfg.builtinCompactor || {};
  if (optCfg.budgetMode === 'full' || b.enabled === false) {
    return false;
  }
  return {
    enabled: true,
    collapseCr: b.collapseCr !== false,
    foldRepeats: b.foldRepeats !== false,
    compactTests: !usedRtk && b.compactTests !== false,
    compactLintBuild: !usedRtk && b.compactLintBuild !== false,
    skipSemantic: !!usedRtk
  };
}

function formatCommandRunResult(r, {
  subject = 'exact same command',
  detachSubject = 'Command',
  detachAfterMs = DEFAULT_DETACH_AFTER_MS,
  maxOutputChars = 20000,
  metaBase = {},
  outputSuffix = '',
  redactSecrets = (s) => String(s ?? ''),
  compactOpts = null
} = {}) {
  const warnPrefix = r.overlapWarning ? `${r.overlapWarning}\n\n` : '';
  const effCompactOpts = compactOpts === false
    ? false
    : (r.usedRtk ? { ...(compactOpts || {}), skipSemantic: true } : compactOpts);
  const attachSavings = (meta, detailed) => {
    const out = { ...meta };
    if (r.usedRtk) out.rtkWrapped = true;
    if (detailed && detailed.rawChars > detailed.compactedChars && detailed.compactor && detailed.compactor !== 'none') {
      out._tokenSavings = {
        rawChars: detailed.rawChars,
        sentChars: detailed.compactedChars,
        compactor: r.usedRtk ? 'rtk' : detailed.compactor
      };
    }
    return out;
  };
  if (r.coalesced && r.running) {
    const prefix = r.jobId
      ? `[Coalesced: ${subject} is already running as ${r.jobId} (pid ${r.pid}, started ${formatDurationMs(r.elapsedMs)} ago). Inspect with check_jobs(id: "${r.jobId}") instead of re-running, or pass force: true.]\n\nPartial output so far:\n`
      : `[Coalesced: ${subject} is already running (pid ${r.pid ?? 'unknown'}, started ${formatDurationMs(r.elapsedMs)} ago). Wait for it to finish or inspect check_jobs(), or pass force: true.]\n\nPartial output so far:\n`;
    const detailed = formatWrappedCommandOutputDetailed(prefix, r.output, maxOutputChars, '(no output yet)', redactSecrets, effCompactOpts);
    return { text: detailed.text, meta: attachSavings({ ...metaBase, coalesced: true, detached: true, jobId: r.jobId, pid: r.pid }, detailed) };
  }
  if (r.coalesced && r.cached) {
    const prefix = `[Deduplicated: ${subject} finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`;
    const detailed = formatWrappedCommandOutputDetailed(prefix, r.output, maxOutputChars, '(no output)', redactSecrets, effCompactOpts);
    return {
      text: detailed.text,
      meta: attachSavings({ ...metaBase, coalesced: true, cached: true, exitCode: r.exitCode }, detailed),
      isError: r.exitCode !== 0,
      error: r.exitCode !== 0 ? detailed.text : ''
    };
  }
  if (r.detached) {
    const prefix = `${warnPrefix}${detachSubject} is still running after ${detachAfterMs} ms — detached to background job ${r.jobId} (pid ${r.pid}).\nUse check_jobs(id: "${r.jobId}") to check progress or background_job(action: "stop", id: "${r.jobId}") to terminate it.\n\nPartial output so far:\n`;
    const detailed = formatWrappedCommandOutputDetailed(prefix, r.output, maxOutputChars, '(no output yet)', redactSecrets, effCompactOpts);
    return {
      text: detailed.text,
      meta: attachSavings({ ...metaBase, detached: true, jobId: r.jobId, pid: r.pid }, detailed)
    };
  }
  const detailed = formatWrappedCommandOutputDetailed(`${warnPrefix}Exit code: ${r.exitCode}\n\n`, (r.output || '') + outputSuffix, maxOutputChars, '(no output)', redactSecrets, effCompactOpts);
  return {
    text: detailed.text,
    meta: attachSavings({ ...metaBase, exitCode: r.exitCode }, detailed),
    isError: r.exitCode !== 0,
    error: r.exitCode !== 0 ? detailed.text : ''
  };
}

function createProcessRunner({
  pathGuard,
  getProjectRoot,
  loadPresets,
  redactSecrets = (s) => String(s ?? ''),
  onLog = () => {},
  onJobsChanged,
  onJobActivity = null,
  getCliRunner = () => null,
  getOptimizerConfig = () => null,
  ricogateMcpHome = '',
  now = Date.now
}) {
  const coalescer = createRunCoalescer({
    now,
    onClearCache: () => {
      const cr = getCliRunner();
      if (cr && typeof cr.clearCompletedCache === 'function') {
        cr.clearCompletedCache();
      }
    }
  });

  const activeStatusWaiters = new Map();

  const jobStore = createJobStore({
    redactSecrets,
    onJobsChanged,
    onJobActivity,
    onJobKilled: (jobId) => coalescer.releaseByJobId(jobId),
    onReset: () => {
      activeStatusWaiters.clear();
      coalescer.clearActiveRuns();
    },
    now
  });

  function normalizeShellKey(shellOpt) {
    const s = String(shellOpt || 'auto').trim().toLowerCase();
    if (!s || s === 'auto') return process.platform === 'win32' ? 'cmd' : 'sh';
    return s;
  }

  async function waitForJobCoalesced(id, waitMs = 0, waiterKey = '', signal = null) {
    const resolvedId = normalizeJobId(id) || String(id || '');
    const clamped = Math.max(0, Math.min(25000, Math.floor(Number(waitMs) || 0)));
    const key = waiterKey || `${resolvedId}:default`;
    const existing = activeStatusWaiters.get(key);
    if (existing) {
      if (clamped <= 0 || (signal && signal.aborted)) {
        return { job: jobStore.jobs.get(resolvedId) || null, coalesced: true };
      }
      await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let onAbort = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (signal && onAbort) {
            try { signal.removeEventListener('abort', onAbort); } catch {}
          }
          resolve();
        };
        timer = setTimeout(done, clamped);
        if (typeof timer.unref === 'function') timer.unref();
        if (signal) {
          onAbort = () => done();
          signal.addEventListener('abort', onAbort, { once: true });
        }
        existing.promise.then(done, done);
      });
      return { job: jobStore.jobs.get(resolvedId) || null, coalesced: true };
    }
    const p = jobStore.waitForJob(resolvedId, clamped, signal).finally(() => {
      if (activeStatusWaiters.get(key)?.promise === p) {
        activeStatusWaiters.delete(key);
      }
    });
    activeStatusWaiters.set(key, { promise: p });
    const job = await p;
    return { job, coalesced: false };
  }

  function ensureEntryPromoted(entry) {
    if (entry && !entry.jobId && typeof entry.promoteNow === 'function') {
      try { entry.promoteNow(); } catch {}
    }
  }

  function acquireRunSlot(cmdNorm, rawCmd, { force = false, allowCompletedCache = true } = {}) {
    const decision = coalescer.evaluate(cmdNorm, { force, allowCompletedCache });

    if (decision.action === 'stale_running') {
      const { entry, elapsedMs } = decision;
      ensureEntryPromoted(entry);
      const ref = entry.jobId
        ? ` as ${entry.jobId}. Stop it with background_job(action: "stop", id: "${entry.jobId}") before re-running, or pass force: true to run concurrently.`
        : `. Wait for it to finish, inspect check_jobs(), or pass force: true to run concurrently.`;
      throw codedError(
        'STALE_COMMAND_RUNNING',
        `Stale pre-edit command ("${String(entry.rawCmd || '').slice(0, 80)}") started ${formatDurationMs(elapsedMs)} ago before recent file edits is still running${ref}`
      );
    }

    if (decision.action === 'coalesce_running') {
      const { entry, elapsedMs } = decision;
      ensureEntryPromoted(entry);
      const partial = typeof entry.getPartialOutput === 'function' ? entry.getPartialOutput() : '';
      return {
        coalesced: true,
        running: true,
        jobId: entry.jobId,
        pid: entry.pid,
        elapsedMs,
        output: partial,
        overlapWarning: ''
      };
    }

    if (decision.action === 'coalesce_cached') {
      return {
        coalesced: true,
        cached: true,
        ageMs: decision.ageMs,
        exitCode: decision.exitCode,
        output: decision.output,
        errorCode: decision.errorCode,
        overlapWarning: ''
      };
    }

    if (decision.action === 'rate_limited') {
      const { entry, elapsedMs, waitMs } = decision;
      throw codedError(
        'RATE_LIMITED',
        `Rate limited: another command ("${String(entry.rawCmd || '').slice(0, 60)}") started ${elapsedMs}ms ago and is still running. Wait ${waitMs}ms before starting a new command.`
      );
    }

    let overlapWarning = '';
    if (decision.overlapEntry) {
      ensureEntryPromoted(decision.overlapEntry);
      const jobRef = decision.overlapEntry.jobId ? ` (promoted to ${decision.overlapEntry.jobId})` : '';
      overlapWarning = `[Notice: another command ("${String(decision.overlapEntry.rawCmd || '').slice(0, 80)}") was still running in the foreground${jobRef}, started ${formatDurationMs(decision.overlapElapsedMs)} ago. Both commands are now running concurrently — avoid overlapping heavy builds/tests.]`;
    }

    const { runId, entry } = coalescer.registerRun(cmdNorm, rawCmd, decision.nowMs);
    return { coalesced: false, runId, entry, overlapWarning };
  }

  async function startJob(command, shellOpt = 'auto', { force = false, cwd = null, cwdRel = '.' } = {}) {
    if (jobStore.countRunningJobs() >= MAX_RUNNING_JOBS) {
      throw new Error(`Too many concurrent background jobs (limit ${MAX_RUNNING_JOBS}); stop an existing job first`);
    }
    const effCwd = cwd || getProjectRoot();
    const normCmd = `${canonKeyPath(effCwd)}::shell:${normalizeShellKey(shellOpt)}::${normalizeShellCmd(command)}`;
    const reg = acquireRunSlot(normCmd, command, { force, allowCompletedCache: false });
    if (reg.coalesced && reg.running) {
      return {
        id: reg.jobId,
        pid: reg.pid,
        command,
        coalesced: true,
        elapsedMs: reg.elapsedMs,
        overlapWarning: ''
      };
    }
    const { runId, entry: runEntry, overlapWarning } = reg;
    let spec;
    try {
      spec = await resolveShellCommandAsync(command, shellOpt, getProjectRoot());
    } catch (err) {
      coalescer.releaseRun(runId);
      throw err;
    }
    const child = spawn(spec.file, spec.args, {
      cwd: effCwd,
      env: buildSafeChildEnv(),
      windowsHide: true,
      windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
      detached: process.platform !== 'win32'
    });
    const job = jobStore.createJobRecord({
      pid: child.pid,
      command,
      cwdRel,
      startedAtMs: runEntry.startedAt,
      overlapWarning
    });
    if (!job) {
      coalescer.releaseRun(runId);
      killProcessTree(child.pid);
      throw new Error(`Too many concurrent background jobs (limit ${MAX_RUNNING_JOBS}); stop an existing job first`);
    }
    const id = job.id;
    runEntry.pid = child.pid;
    runEntry.jobId = id;
    runEntry.getPartialOutput = () => job.log.trim();
    const push = d => { jobStore.appendJobLog(job, d.toString()); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);

    return await new Promise((resolve, reject) => {
      let settled = false;
      let closed = false;
      let exitGraceTimer = null;
      const settleOk = () => {
        if (settled) return;
        settled = true;
        resolve(job);
      };
      const timer = setTimeout(settleOk, 250);
      if (typeof timer.unref === 'function') timer.unref();

      const finalizeClose = (code) => {
        if (closed) return;
        closed = true;
        if (exitGraceTimer) { clearTimeout(exitGraceTimer); exitGraceTimer = null; }
        coalescer.releaseRun(runId);
        if (job.status === 'running') job.status = 'exited';
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        job.exitCode = code;
        jobStore.notifyJobFinished(id);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (code !== 0) {
            jobStore.deleteJob(id);
            const detail = redactSecrets(stripAnsi(job.log)).trim();
            return reject(new Error(`Command failed to start (exit ${code ?? -1})${detail ? ': ' + detail : ''}`));
          }
          jobStore.pruneFinishedJobs();
          return resolve(job);
        }
        jobStore.pruneFinishedJobs();
      };

      child.on('exit', code => {
        if (closed || exitGraceTimer) return;
        exitGraceTimer = setTimeout(() => {
          exitGraceTimer = null;
          if (closed) return;
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          finalizeClose(code);
        }, 1000);
        if (typeof exitGraceTimer.unref === 'function') exitGraceTimer.unref();
      });

      child.on('close', code => {
        finalizeClose(code);
      });
      child.on('error', err => {
        if (exitGraceTimer) { clearTimeout(exitGraceTimer); exitGraceTimer = null; }
        closed = true;
        coalescer.releaseRun(runId);
        if (job.status === 'running') job.status = 'error';
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        jobStore.appendJobLog(job, `\n${err.message}`);
        jobStore.notifyJobFinished(id);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          jobStore.deleteJob(id);
          return reject(new Error(`Failed to start command: ${err.message}`));
        }
        jobStore.pruneFinishedJobs();
      });
    });
  }

  function spawnManagedProcess(spec, {
    cwd,
    cwdRel = '.',
    rawCmd,
    cmdNorm,
    runId,
    runEntry,
    overlapWarning,
    timeoutMs,
    detachAfterMs,
    keepTimeoutAfterDetach = false,
    disableAutoDetach = false,
    forceNoShell = false,
    extraEnv = null,
    abortLabel = 'command',
    signal = null,
    appendLiveOutput = null,
    onDetachedJob = null
  }) {
    return new Promise((resolve) => {
      const baseEnv = buildSafeChildEnv();
      const childEnv = (extraEnv && typeof extraEnv === 'object') ? { ...baseEnv, ...extraEnv } : baseEnv;
      const child = spawn(spec.file, spec.args, {
        cwd,
        env: childEnv,
        ...(forceNoShell ? { shell: false } : {}),
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32'
      });
      runEntry.pid = child.pid;
      let out = '';
      let settled = false;
      let didTimeout = false;
      let wasAborted = false;
      let detachedJob = null;
      let forceTimer = null;
      let detachTimer = null;
      let onAbort = null;
      runEntry.getPartialOutput = () => (detachedJob ? detachedJob.log : out).trim();
      const cleanupSignal = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
          onAbort = null;
        }
      };
      const done = (res, { keepTimer = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        if (!keepTimer) clearTimeout(timer);
        if (detachTimer) clearTimeout(detachTimer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve({ ...res, overlapWarning });
      };
      const promoteAndDetach = ({ keepTimer = false, aborted = false, logOnSuccess = null } = {}) => {
        if (settled) return null;
        const job = detachedJob || jobStore.promoteChildToJob(child, rawCmd, out, runEntry.startedAt, cwdRel);
        if (!job) return null;
        if (!detachedJob) {
          detachedJob = job;
          runEntry.jobId = job.id;
          if (typeof onDetachedJob === 'function') {
            try { onDetachedJob(job.id); } catch {}
          }
        }
        if (keepTimer && typeof timer !== 'undefined' && timer && typeof timer.unref === 'function') {
          timer.unref();
        }
        if (typeof logOnSuccess === 'function') {
          onLog('warn', logOnSuccess(job));
        }
        const partial = (detachedJob ? detachedJob.log : out).trim();
        done(
          { exitCode: null, detached: true, ...(aborted ? { aborted: true } : {}), jobId: job.id, pid: job.pid, output: partial },
          { keepTimer }
        );
        return job;
      };
      runEntry.promoteNow = () => detachedJob || promoteAndDetach({ keepTimer: true });
      const push = d => {
        const s = d.toString();
        if (typeof appendLiveOutput === 'function') {
          try { appendLiveOutput(s); } catch {}
        }
        if (detachedJob) {
          jobStore.appendJobLog(detachedJob, s);
          return;
        }
        out += s;
        if (out.length > 300000) out = out.slice(-300000);
      };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => {
        coalescer.releaseRun(runId);
        if (detachedJob) {
          if (detachedJob.status === 'running') {
            detachedJob.status = 'timed_out';
            if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
            jobStore.appendJobLog(detachedJob, '\n[timed out]');
            jobStore.killJob(detachedJob);
            jobStore.pruneFinishedJobs();
          }
          if (!settled) {
            didTimeout = true;
            done({ exitCode: -1, output: detachedJob.log.trim() });
          }
          return;
        }
        didTimeout = true;
        jobStore.killJob({ pid: child.pid });
        out += '\n[timed out]';
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          done({ exitCode: -1, timedOut: true, output: out.trim() });
        }, 2500);
        forceTimer.unref();
      }, timeoutMs);
      const effDetachMs = disableAutoDetach ? 0 : clampDetachAfterMs(detachAfterMs);
      if (!disableAutoDetach && effDetachMs > 0 && effDetachMs < timeoutMs) {
        detachTimer = setTimeout(() => {
          promoteAndDetach({ keepTimer: keepTimeoutAfterDetach });
        }, effDetachMs);
        if (typeof detachTimer.unref === 'function') detachTimer.unref();
      }
      if (signal) {
        onAbort = () => {
          if (settled) return;
          const job = promoteAndDetach({
            keepTimer: true,
            aborted: true,
            logOnSuccess: (j) => `Client disconnected mid-${abortLabel} — promoted PID ${child.pid} to ${j.id}`
          });
          if (!job) {
            wasAborted = true;
            coalescer.releaseRun(runId);
            jobStore.killJob({ pid: child.pid });
            onLog('warn', `Client disconnected mid-${abortLabel} and max background jobs reached — terminated PID ${child.pid}`);
            done({ exitCode: -1, aborted: true, output: (out + '\n[aborted: client disconnected]').trim() });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      let closed = false;
      let exitGraceTimer = null;
      const finalizeClose = (code) => {
        if (closed) return;
        closed = true;
        if (exitGraceTimer) { clearTimeout(exitGraceTimer); exitGraceTimer = null; }
        coalescer.releaseRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          const wasRunning = detachedJob.status === 'running';
          if (wasRunning) detachedJob.status = 'exited';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.exitCode = code;
          jobStore.notifyJobFinished(detachedJob.id);
          jobStore.pruneFinishedJobs();
          const finalOut = detachedJob.log.trim();
          if (wasRunning && detachedJob.status === 'exited' && !didTimeout && !wasAborted) {
            coalescer.recordCompleted(cmdNorm, code, finalOut, '', runEntry.mutationEpoch);
          }
          if (settled) return;
          const effectiveCode = (didTimeout || wasAborted) ? -1 : code;
          done({ exitCode: effectiveCode, ...(didTimeout ? { timedOut: true } : {}), ...(wasAborted ? { aborted: true } : {}), output: finalOut });
          return;
        }
        if (!didTimeout && !wasAborted) {
          coalescer.recordCompleted(cmdNorm, code, out.trim(), '', runEntry.mutationEpoch);
        }
        const effectiveCode = (didTimeout || wasAborted) ? -1 : code;
        done({ exitCode: effectiveCode, ...(didTimeout ? { timedOut: true } : {}), ...(wasAborted ? { aborted: true } : {}), output: out.trim() });
      };
      child.on('exit', code => {
        if (closed || exitGraceTimer) return;
        exitGraceTimer = setTimeout(() => {
          exitGraceTimer = null;
          if (closed) return;
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          finalizeClose(code);
        }, 1000);
        if (typeof exitGraceTimer.unref === 'function') exitGraceTimer.unref();
      });
      child.on('close', code => {
        finalizeClose(code);
      });
      child.on('error', err => {
        if (exitGraceTimer) { clearTimeout(exitGraceTimer); exitGraceTimer = null; }
        closed = true;
        coalescer.releaseRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'error';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          jobStore.appendJobLog(detachedJob, `\n${err.message}`);
          jobStore.notifyJobFinished(detachedJob.id);
          jobStore.pruneFinishedJobs();
          if (settled) return;
          done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
          return;
        }
        done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
      });
    });
  }

  async function executeManagedRun({
    cmdNorm,
    rawCmd,
    cwd,
    cwdRel = '.',
    resolveSpec,
    timeoutMs = 120000,
    detachAfterMs = DEFAULT_DETACH_AFTER_MS,
    keepTimeoutAfterDetach = false,
    disableAutoDetach = false,
    forceNoShell = false,
    extraEnv = null,
    abortLabel = 'command',
    signal = null,
    appendLiveOutput = null,
    onDetachedJob = null,
    force = false
  }) {
    if (signal && signal.aborted) {
      throw new Error(`Request aborted before ${abortLabel} started`);
    }
    const reg = acquireRunSlot(cmdNorm, rawCmd, { force });
    if (reg.coalesced) {
      return {
        coalesced: true,
        running: !!reg.running,
        cached: !!reg.cached,
        detached: !!reg.running,
        jobId: reg.jobId || null,
        pid: reg.pid || null,
        elapsedMs: reg.elapsedMs || 0,
        ageMs: reg.ageMs || 0,
        exitCode: reg.running ? null : reg.exitCode,
        output: reg.output || '',
        errorCode: reg.errorCode || '',
        overlapWarning: ''
      };
    }
    const { runId, entry: runEntry, overlapWarning } = reg;
    let spec;
    try {
      spec = await resolveSpec();
    } catch (err) {
      coalescer.releaseRun(runId);
      throw err;
    }
    return await spawnManagedProcess(spec, {
      cwd,
      cwdRel,
      rawCmd,
      cmdNorm,
      runId,
      runEntry,
      overlapWarning,
      timeoutMs,
      detachAfterMs,
      keepTimeoutAfterDetach,
      disableAutoDetach,
      forceNoShell,
      extraEnv,
      abortLabel,
      signal,
      appendLiveOutput,
      onDetachedJob
    });
  }

  async function resolveActiveRtkForRun(rawOutput = false) {
    if (rawOutput) return null;
    const optCfg = typeof getOptimizerConfig === 'function' ? getOptimizerConfig() : null;
    if (!optCfg || !optCfg.rtk || !optCfg.rtk.enabled) return null;
    const resolved = await resolveRtkBinaryAsync({
      ricogateMcpHome,
      customPath: optCfg.rtk.customPath || '',
      projectRoot: getProjectRoot()
    });
    if (!resolved.path) return null;
    return { bin: resolved.path, scope: optCfg.rtk.scope || 'shell_and_presets' };
  }

  async function runCommand(command, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, keepTimeoutAfterDetach = false, { signal = null, shell = 'auto', appendLiveOutput = null, onDetachedJob = null, force = false, rawOutput = false, cwd = null, cwdRel = '.' } = {}) {
    const effCwd = cwd || getProjectRoot();
    let effCommand = command;
    let usedRtk = false;
    const rtkInfo = await resolveActiveRtkForRun(rawOutput);
    if (rtkInfo && rtkInfo.bin) {
      const rewritten = await tryRewriteShellCommandWithRtkAsync(rtkInfo.bin, command, effCwd);
      if (rewritten) {
        effCommand = rewritten;
        usedRtk = true;
      }
    }
    const modeSuffix = rawOutput ? '::raw' : (usedRtk ? '::rtk' : '');
    const normCmd = `${canonKeyPath(effCwd)}::shell:${normalizeShellKey(shell)}::${normalizeShellCmd(command)}${modeSuffix}`;
    const res = await executeManagedRun({
      cmdNorm: normCmd,
      rawCmd: command,
      cwd: effCwd,
      cwdRel,
      resolveSpec: () => resolveShellCommandAsync(effCommand, shell, getProjectRoot()),
      timeoutMs,
      detachAfterMs,
      keepTimeoutAfterDetach,
      disableAutoDetach: false,
      forceNoShell: false,
      extraEnv: usedRtk ? { RTK_TELEMETRY_DISABLED: '1' } : null,
      abortLabel: 'command',
      signal,
      appendLiveOutput,
      onDetachedJob,
      force
    });
    return usedRtk ? { ...res, usedRtk: true } : res;
  }

  async function runPresetArgv(argv, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, jobLabel = '', keepTimeoutAfterDetach = false, { signal = null, presetName = '', appendLiveOutput = null, onDetachedJob = null, cwd = null, force = false, rawOutput = false, disableAutoDetach = false } = {}) {
    if (!Array.isArray(argv) || !argv.length) {
      throw new Error('Preset argv must be a non-empty array');
    }
    const projectRoot = getProjectRoot();
    const effCwd = cwd || projectRoot;
    let effArgv = argv;
    let usedRtk = false;
    const rtkInfo = await resolveActiveRtkForRun(rawOutput);
    if (rtkInfo && rtkInfo.bin) {
      const wrapped = tryWrapArgvWithRtk(rtkInfo.bin, argv, { scope: rtkInfo.scope, isPresetOrProfile: true });
      if (wrapped) {
        effArgv = wrapped;
        usedRtk = true;
      }
    }
    const [rawFile, ...pargs] = effArgv;
    const rawCmd = jobLabel || argv.join(' ');
    const modeSuffix = rawOutput ? '::raw' : (usedRtk ? '::rtk' : '');
    const cmdNorm = `${canonKeyPath(projectRoot)}::cwd:${canonKeyPath(effCwd)}::${normalizeShellCmd(rawCmd)}${modeSuffix}`;
    const res = await executeManagedRun({
      cmdNorm,
      rawCmd,
      cwd: effCwd,
      cwdRel: '.',
      resolveSpec: () => resolveWin32PresetSpawn(rawFile, pargs, effCwd),
      timeoutMs,
      detachAfterMs,
      keepTimeoutAfterDetach,
      disableAutoDetach,
      forceNoShell: true,
      extraEnv: usedRtk ? { RTK_TELEMETRY_DISABLED: '1' } : null,
      abortLabel: 'preset',
      signal,
      appendLiveOutput,
      onDetachedJob,
      force
    });
    return usedRtk ? { ...res, usedRtk: true } : res;
  }

  async function runPreset(presetName, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, keepTimeoutAfterDetach = false, { signal = null, appendLiveOutput = null, onDetachedJob = null, force = false, rawOutput = false } = {}) {
    const presets = loadPresets();
    const names = Object.keys(presets);
    if (!names.length) throw new Error('No presets configured in ~/.ricogate-mcp/config.json');
    const rawEntry = presets[presetName];
    if (!rawEntry) throw new Error(`Unknown preset "${presetName}". Available presets: ${names.join(', ')}`);
    const entry = normalizePresetSpec(rawEntry);
    if (!entry.argv.length) throw new Error(`Preset "${presetName}" has an empty command`);
    let resolvedCwd = null;
    if (entry.cwd) {
      resolvedCwd = pathGuard.resolveInProject(entry.cwd);
      let st;
      try {
        st = await fs.promises.stat(resolvedCwd);
      } catch {
        throw codedError('INVALID_PRESET', `Preset "${presetName}" working directory not found: ${entry.cwd}`);
      }
      if (!st.isDirectory()) {
        throw codedError('INVALID_PRESET', `Preset "${presetName}" working directory is not a folder: ${entry.cwd}`);
      }
    }
    const labelCwd = entry.cwd ? ` [${entry.cwd}]` : '';
    const r = await runPresetArgv(entry.argv, timeoutMs, detachAfterMs, `preset:${presetName}${labelCwd} (${entry.argv.join(' ')})`, keepTimeoutAfterDetach, {
      signal,
      presetName,
      appendLiveOutput,
      onDetachedJob,
      cwd: resolvedCwd,
      force,
      rawOutput
    });
    return { ...r, presetCwd: entry.cwd || '', presetReadOnly: !!entry.readOnly };
  }

  async function runStructuredCommand(argv, { toolLabel, binName, profileLabel, settingKey, cwd = null, timeoutMs, detachAfterMs, maxOutputChars, force = false, rawOutput = undefined, metaExtra = {}, ctx } = {}) {
    const optCfg = typeof getOptimizerConfig === 'function' ? getOptimizerConfig() : null;
    const effRawOutput = rawOutput !== undefined ? !!rawOutput : !!ctx?.rawOutput;
    const defaultMaxOut = (optCfg && optCfg.budgetMode === 'economy') ? 10000 : 20000;
    const {
      timeoutMs: effTimeout,
      detachAfterMs: effDetach,
      maxOutputChars: maxOut,
      hasExplicitTimeout
    } = parseExecOptions(
      { timeout_ms: timeoutMs, detach_after_ms: detachAfterMs, max_output_chars: maxOutputChars },
      { minTimeoutMs: 1000, defaultMaxOutputChars: defaultMaxOut, clamp: true }
    );
    const label = `${toolLabel} (${argv.join(' ')})`;
    const r = await runPresetArgv(argv, effTimeout, effDetach, label, hasExplicitTimeout, {
      signal: ctx?.signal || null,
      appendLiveOutput: ctx?.appendLiveOutput || null,
      onDetachedJob: ctx?.onDetachedJob || null,
      cwd,
      force: !!force,
      rawOutput: effRawOutput
    });
    if (r.exitCode === -1 && (r.errorCode === 'ENOENT' || /\bENOENT\b/i.test(String(r.output || '')))) {
      throw new Error(`Executable not found ("${binName}") — verify ${settingKey} in the ${profileLabel} profile settings.`);
    }
    return formatCommandRunResult(r, {
      subject: toolLabel,
      detachSubject: toolLabel,
      detachAfterMs: effDetach,
      maxOutputChars: maxOut,
      metaBase: metaExtra,
      redactSecrets,
      compactOpts: buildCompactOptsFromOptimizer(optCfg, { rawOutput: effRawOutput, usedRtk: !!r.usedRtk })
    });
  }

  return {
    jobs: jobStore.jobs,
    normalizeJobId,
    getJobLog: jobStore.getJobLog,
    waitForJob: jobStore.waitForJob,
    waitForJobCoalesced,
    pruneFinishedJobs: jobStore.pruneFinishedJobs,
    stopJob: jobStore.stopJob,
    killJob: jobStore.killJob,
    stopAllJobs: jobStore.stopAllJobs,
    resetJobs: jobStore.resetJobs,
    promoteChildToJob: jobStore.promoteChildToJob,
    clearCommandDedupCache: coalescer.clearCompletedCache,
    resolveShellCommandAsync: (command, shellOpt) => resolveShellCommandAsync(command, shellOpt, getProjectRoot()),
    startJob,
    runCommand,
    isRegularFileAsync,
    resolveWin32PresetSpawn,
    runPresetArgv,
    runPreset,
    findSystemBinaryAsync,
    resolveProfileBinary,
    runStructuredCommand
  };
}

module.exports = {
  MAX_FINISHED_JOBS,
  MAX_RUNNING_JOBS,
  MIN_DETACH_AFTER_MS,
  MAX_DETACH_AFTER_MS,
  DEFAULT_DETACH_AFTER_MS,
  clampDetachAfterMs,
  sleepAbortable,
  formatDurationMs,
  buildExecSchemaProps,
  parseExecOptions,
  buildCompactOptsFromOptimizer,
  formatCommandRunResult,
  createProcessRunner
};
