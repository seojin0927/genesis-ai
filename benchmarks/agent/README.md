# Genesis Agent Benchmark

This suite measures the real agent against immutable TypeScript, Python, and
Rust tasks. It does not synthesize success, randomize outcomes, or accept an
agent's self-reported completion without filesystem and executable evidence.

## Corpus

`corpus/` contains 15 tasks: every combination of three languages and five
categories (`targeted-edit`, `multi-file-feature`, `refactor`,
`runtime-debug`, and `failure-recovery`). Each task includes:

- an isolated seed fixture;
- a strict task manifest and allowed-change scope;
- required output paths;
- executable typecheck/test commands;
- a versioned oracle patch.

`materialize_corpus.py` is the canonical corpus source. Regenerate and validate:

```powershell
python -m benchmarks.agent.materialize_corpus
python -m pytest benchmarks/agent/tests/test_corpus.py -q
```

## Agent adapter contract

The runner invokes adapter argv directly without a shell. The adapter receives:

- `GENESIS_BENCH_REQUEST`: JSON request path;
- `GENESIS_BENCH_RESULT`: required JSON result path;
- `GENESIS_BENCH_WORKSPACE`: isolated workspace;
- `GENESIS_BENCH_TELEMETRY`: detailed telemetry output path;
- `GENESIS_BENCH_RUN_ID` and `GENESIS_BENCH_TASK_ID`.

Exact argv placeholders `{request}`, `{result}`, `{workspace}`, `{telemetry}`,
`{run_id}`, and `{task_id}` are also available.

The local adapter must be explicitly acknowledged with
`--trusted-local-adapter`. Workspace copying, a minimal environment allowlist,
and process-tree termination do not remove the adapter process's host OS file
permissions; use only the trusted Genesis binary or another audited adapter.

The result file must use schema version 1:

```json
{
  "schema_version": 1,
  "run_id": "request run id",
  "task_id": "request task id",
  "model_id": "resolved model id",
  "provider_type": "genesis",
  "provider_endpoint_sha256": "64 lowercase hex characters",
  "status": "completed",
  "started_at_ms": 1000,
  "ended_at_ms": 2500,
  "first_valid_edit_ms": 400,
  "replans": 1,
  "diagnostics_retries": 0,
  "input_tokens": 1200,
  "output_tokens": 500,
  "user_undo_count": 0,
  "dropped_tool_calls": 0,
  "dropped_model_calls": 0,
  "dropped_failures": 0,
  "tool_calls": [
    {
      "name": "edit_file",
      "fingerprint": "edit_file:src/example.ts:content-hash",
      "success": true
    }
  ],
  "error": null
}
```

`completed` is not enough to pass. The runner independently verifies changed
paths, required files, compilation, tests, process exit status, timeouts, and
telemetry completeness. Any dropped telemetry records fail closed.

## Baseline execution

Three repetitions are mandatory unless `--allow-short-runs` is explicitly used
for harness development:

```powershell
cd genesis
npm run tauri build
cd ..

python -m benchmarks.agent.cli `
  --repetitions 3 `
  --output benchmark-results/legacy `
  --model your-configured-model-id `
  --trusted-local-adapter `
  --agent-command -- path/to/Genesis.exe --genesis-benchmark-request {request}
```

The production Tauri binary contains the real adapter bootstrap. Benchmark mode
is activated only by `--genesis-benchmark-request`; it switches to the isolated
workspace, invokes the unchanged `AIAgent.run` legacy loop, captures its
per-run telemetry, restores persisted workspace/approval settings, writes the
adapter result, and exits. Provider credentials and endpoints remain in the
normal Genesis application configuration and are never copied into artifacts.

Artifacts include a current-run `runs.jsonl`, immutable
`batches/<batch-id>/runs.jsonl`, per-run before/after hash manifests, canonical
patches, final tracked-source archives, request/result/log evidence, and
`summary.json` with corpus/environment/adapter identity plus strict
all-repetition task success,
per-run success, test, latency, retry, duplicate-tool, diagnostics, token, and
undo metrics. An output lock rejects concurrent writers.
Baseline comparison fails closed when corpus, task order inputs, repetition
count, model, platform, Python version, or dependency lock hashes differ.

Compare a candidate run against a locked baseline:

```powershell
python -m benchmarks.agent.compare `
  benchmark-results/legacy/summary.json `
  benchmark-results/candidate/summary.json
```

The comparison fails on any success-rate or test-pass-rate degradation and on
any task that was consistently green in the baseline but regressed.

## Repository quality gate

Run all frontend, corpus, backend-lightweight, and Rust checks:

```powershell
python scripts/verify_quality.py
```
