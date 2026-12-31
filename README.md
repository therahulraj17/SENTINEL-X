# SENTINEL-X

**Private cybersecurity lab · 0.2.0-lab.1**

Run a simulated outbreak alongside legitimate bulk edits. The Response Lab opens with a security awareness banner and a four-stage workflow. It shows when a workload needs review, when its sends and writes are held, and whether a damaged file can be restored. Investigation evidence stays in a separate offline review workflow.

![Response Lab ready with the security awareness banner and exercise workflow](docs/screenshots/operator-ready.png)

## Run the console on Windows

Use Node.js 25.8.2 and npm 11.11.1. The lab uses Node built-ins. From the repository root in VS Code PowerShell, run:

```powershell
if (-not (Test-Path config.local.json)) {
    Copy-Item config.example.json config.local.json
}
npm.cmd start
```

Open the loopback address printed in the terminal. Set the port to 0 in your local config to request an available port. Type `stop` in the service terminal to shut down.

## Try verified recovery

Choose **Verified recovery** and select **Run exercise**. The lab holds the suspect workload, restores a disposable order from its checkpoint, and checks that an unrelated edit survives. Then try **Corrupt checkpoint** to see recovery refused while the fixture stays isolated.

![Response Lab after recovery, showing the restore and integrity result](docs/screenshots/verified-recovery.png)

## Reproduce the results

```powershell
npm.cmd test
node scripts/demo-release.mjs
node scripts/validate.mjs
```

The demo exercises all five operator scenarios and checks offline review using disposable evidence. The seeded comparison runs both policies on the same 2,304 synthetic episodes.

| Measure | Endpoint only | Endpoint and communication |
| --- | ---: | ---: |
| Outbreak alert recall | 80.8% | 92.9% |
| False alerts | 3 | 108 |
| Onward simulated deliveries | 2,764 | 2,764 |
| Legitimate workloads falsely held | 3 | 3 |

Communication increased alert recall at the shipped thresholds. Both policies allowed the same number of deliveries. In the separate recovery fixtures, all 20 valid checkpoints restored, all four corrupt checkpoints were refused, and all 24 unrelated edits survived. [Evaluation and limitations](docs/evaluation.md)

The console serves synthetic exercises on 127.0.0.1. Keep keys, audit journals and custodian receipts outside this checkout. Offline review relies on possession of the key and custodian files. Public redistribution requires a rights and licence review.
