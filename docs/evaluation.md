# Phase 11 · Independent validation

## Findings

**H1 showed no containment improvement under the shipped fixture policies.** Each arm completed 2,764 onward simulated deliveries across 1,152 outbreaks. The paired difference was 0.000 deliveries per episode, with a 95% template-bootstrap interval of [0.000, 0.000]. Both arms met the provisional matched false-hold budget in this cohort. The combined arm raised more review alerts, including on benign workloads.

**H2 supported boundary reconstruction in this fixture.** The investigator asserted 662 origins at 57.47% coverage, with zero wrong assertions. On those same episodes, naming the immediate sender as the origin was wrong 662 times. The generator deliberately assigns the immediate sender as an intermediary. The finding is limited to that synthetic arrangement and its trusted receipt lineages.

## Reproduction

From the applied project root:

```powershell
node --version
npm.cmd --version
npm.cmd test
node --check scripts/validate.mjs
node scripts/validate.mjs
```

Node v25.8.2, npm 11.11.1, 64-bit Windows. The [validation runner](../scripts/validate.mjs) emits aggregate JSON. The [recorded run](validation-result.json) contains the full counts and units. The evaluator was run twice and the cohort, policy, attribution and bootstrap outputs matched exactly. Wall time and host resource measurements vary.

The seeded cohort provides 24 generated templates of 96 episodes each, with 1,152 mixed outbreaks and 1,152 benign-only episodes. There is one legitimate workload per episode. The 12,000 ms synthetic horizon is measured from the shared fixture origin at time zero. Detection windows end at 3,000, 6,000 and 9,000 ms. Receipt visibility, event intensity, timing, scoping availability, retries and checkpoint variants vary by seed. Evaluators hold the ground truth. Policies see only their assigned windows, scoped marker and permitted communication evidence. H1 uses the same broker semantics and acknowledgement delay in both arms. Confirmed holds last through the horizon.

Policy logic and thresholds were fixed before generating the held-out cohort. This was a fixed operating point comparison of the shipped fixture policies. It did not estimate a newly calibrated or optimized operating point using an independent training or calibration population. Bootstrap intervals use 2,000 resamples of whole generated templates. Seed 1373706001 generates episodes. Seed 538028582 generates resamples. These intervals describe cohort variation within the declared simulator. Structural contrasts can produce zero-width intervals. Rare false holds and the synthetic workload mix limit transfer.

## H1 · Paired replay

| Metric | Local only | Endpoint plus communication |
|---|---:|---:|
| True alerts | 931 | 1,070 |
| False alerts | 3 | 108 |
| Missed outbreak alerts | 221 | 82 |
| Alert precision | 99.68% | 90.83% |
| Alert recall | 80.82% | 92.88% |
| Confirmed holds across outbreaks | 838 | 838 |
| Outbreaks without a confirmed hold | 314 | 314 |
| Onward attempts including retries | 8,032 | 8,032 |
| Unique completed deliveries | 2,764 | 2,764 |
| Sum of distinct recipients per outbreak | 2,178 | 2,178 |
| Unique denied deliveries | 2,998 | 2,998 |
| Legitimate workloads falsely held | 3 / 2,304 | 3 / 2,304 |
| Benign-only false holds | 3 / 1,152 | 3 / 1,152 |
| Concurrent benign false holds | 0 / 1,152 | 0 / 1,152 |
| Legitimate workloads completing their scheduled write | 2,301 / 2,304 | 2,301 / 2,304 |
| Simulated damage before hold or without hold | 624 | 624 |
| Damaged episodes with a corrupt checkpoint variant | 79 | 79 |

A review or hold counts as an alert. False alerts include non-intervening reviews. Each delivery ID gets a single outcome, and retries reuse it. Each legitimate workload schedules a write at 11.5 seconds. The mixed-episode benign resource is independently scoped. A denied legitimate write remains incomplete through the horizon.

The overall false-hold rate was 0.130% per arm. The bootstrap interval was [0%, 0.304%] in both. The observed rate difference was 0 percentage points. This met the 1% budget and 0.25-point matching tolerance in the approved scope. Experimental scope (see docs/scope.md in the full private release)

| Synthetic latency in milliseconds | Local median / p95 | Combined median / p95 |
|---|---:|---:|
| First alert among alerted outbreaks | 3,000 / 6,000 | 3,000 / 9,000 |
| Both gates acknowledged among held outbreaks | 3,075 / 6,080 | 3,075 / 6,080 |
| First alert to confirmed hold among held outbreaks | 55 / 87 | 57 / 89 |

The scorer supplies either 0.1 or 0.9. A burst can produce an earlier review or add a review where the local policy stays quiet. The combined-only hold rule applies to scores from 0.5 up to 0.8, a range unexercised by the shipped scorer. Identical holds therefore follow from the tested implementation. The simulator used successful paired gate acknowledgements for every hold intent. The 314 episodes without a hold never reached a valid hold decision. Run-time fault handling was checked through the separate suite.

## H2 · Matched reporting coverage

| Evidence condition | Cases | Asserted | Unresolved |
|---|---:|---:|---:|
| Independent and complete | 662 | 662 | 0 |
| Late corroboration | 97 | 0 | 97 |
| Cycle | 65 | 0 | 65 |
| Copied lineage | 77 | 0 | 77 |
| Overlapping clock bounds | 89 | 0 | 89 |
| Competing upstream links | 70 | 0 | 70 |
| Missing upstream link | 92 | 0 | 92 |

Coverage was 662 / 1,152, or 57.47%, with a 95% template-bootstrap interval of [53.82%, 60.59%]. The 50% coverage floor was met. Wrongful assertions were 0 / 662 for corroboration and 662 / 662 for the immediate-peer baseline on that matched set. The paired difference was -100 percentage points with interval [-100, -100]. At natural coverage the baseline asserted on all 1,152 episodes and was wrong on all of them. Complete receipts and controlled lineage assignments encode the fixture boundary, which limits what these values can establish about real attribution.

## Functional assurance and resource costs

The unmodified Phase 10 application suite reported 38 passed, zero failed, skipped or cancelled. It covers startup, detection, containment, retry, restoration, investigation abstention, encrypted audit and the dashboard HTTP contract. The validation runner separately timed 24 disposable recovery and broker trials. The timings below are measured host time. The replay's latency table uses simulation time.

| Check | Observed evidence |
|---|---|
| Verified intact restores | 20 / 20 |
| Corrupt checkpoints refused with the damage marker retained | 4 / 4 |
| Unrelated edits and damage digests preserved | 24 / 24 each |
| Both gates held and confirmed the next send and write denials | 24 / 24 |
| Authorized release followed by successful loopback send | 24 / 24 |
| Authenticated restore and readback, median / p95 | 4.76 / 8.99 ms |
| Corrupt checkpoint refusal, median / p95 | 0.19 / 1.26 ms |
| Hold and follow-up denied send and write, median / p95 | 0.14 / 0.81 ms |

The recorded validation process took 2.78 seconds elapsed, 2.47 seconds user CPU and 0.58 seconds system CPU. Peak RSS was 98,676 KiB. This includes simulation, 2,000 template resamples per interval and timed lab checks. The 624 simulated damage cases per arm are replay outcomes. The 24 actual fixture trials supply restore integrity evidence independently. Browser accessibility and mobile claims remain scoped to the Phase 10 staging browser check.

No legacy model predictions or Kaggle features enter this validation. Applicability to live endpoints, zero-click entry, real propagation, true attribution and production load remains unverified.
