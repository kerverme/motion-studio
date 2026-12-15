# Offline measurements

Median (minimum–maximum) across three runs. Equal rounded values appear once.
See [measurement boundaries and rate assumptions](../PERFORMANCE.md).

115 timed trials completed. No media assertions failed within the retained series. See the separate failure analysis for the pre-fix mux loss and rejected approval fixture.

The median observed sampling interval per trial was 188 ms (range 54–364 ms) including scheduling and process traversal.

![Median resource use for the short cold trials](cold.svg)

## Cold media runs

| Input | Mode | Wall s | CPU s | Mean cores | RSS MiB | Scratch MiB | MP4 MiB |
|---|---|---:|---:|---:|---:|---:|---:|
| Classic | legacy | 6.98 (6.85–7.84) | 6.31 (6.24–6.78) | 0.89 (0.86–0.92) | 484.73 (471.45–488.31) | 3.73 | 1.01 |
| Classic | hybrid | 11.08 (10.71–11.56) | 9.18 (8.78–9.37) | 0.82 (0.81–0.83) | 500.50 (471.34–600.61) | 4.82 | 1.08 |
| Lemo | legacy | 47.96 (43.85–53.80) | 17.37 (16.26–18.40) | 0.36 (0.30–0.42) | 1027.66 (1027.57–1044.16) | 4.92 | 0.78 |
| Lemo | hybrid | 51.63 (46.20–60.74) | 18.03 (17.52–18.18) | 0.34 (0.30–0.39) | 1060.94 (1042.96–1068.30) | 5.25 | 0.83 |
| Parallax | legacy | 77.37 (40.22–77.54) | 23.03 (21.66–25.07) | 0.32 (0.30–0.54) | 803.32 (740.68–820.46) | 11.11 | 1.01 |
| Parallax | hybrid | 69.27 (64.07–86.76) | 27.32 (25.90–34.34) | 0.40 (0.37–0.43) | 807.39 (804.97–817.69) | 18.19 | 1.35 |

## Relative change in cold medians

Hybrid median divided by legacy median, minus one. Positive means more time, space or cost.

| Input | Wall | CPU | RAM | Scratch | MP4 | Compute | Modelled subtotal |
|---|---:|---:|---:|---:|---:|---:|---:|
| Classic | +58.7% | +45.5% | +3.3% | +29.4% | +7.5% | +45.6% | +24.9% |
| Lemo | +7.6% | +3.8% | +3.2% | +6.8% | +6.2% | +4.0% | +4.4% |
| Parallax | -10.5% | +18.6% | +0.5% | +63.7% | +33.7% | +9.5% | +14.0% |

## List-rate scenario per short clip

![Illustrative cost breakdown by component](cost.svg)

One final file stored for one month and transferred once. Full production cost remains unknown.

| Input | Mode | Compute USD | Transfer USD | Storage USD | Subtotal USD | Subtotal THB |
|---|---|---:|---:|---:|---:|---:|
| Classic | legacy | 0.0000579 (0.0000564–0.0000613) | 0.0000528 | 0.0000158 | 0.0001265 (0.0001250–0.0001299) | 0.00430 (0.00425–0.00442) |
| Classic | hybrid | 0.0000844 (0.0000811–0.0000867) | 0.0000567 | 0.0000170 | 0.0001581 (0.0001548–0.0001604) | 0.00537 (0.00526–0.00545) |
| Lemo | legacy | 0.0002173 (0.0002078–0.0002181) | 0.0000411 | 0.0000123 | 0.0002708 (0.0002613–0.0002716) | 0.00921 (0.00888–0.00923) |
| Lemo | hybrid | 0.0002260 (0.0002132–0.0002418) | 0.0000437 | 0.0000131 | 0.0002828 (0.0002700–0.0002986) | 0.00962 (0.00918–0.01015) |
| Parallax | legacy | 0.0002981 (0.0002352–0.0003256) | 0.0000531 | 0.0000159 | 0.0003671 (0.0003043–0.0003947) | 0.01248 (0.01035–0.01342) |
| Parallax | hybrid | 0.0003263 (0.0003230–0.0004247) | 0.0000710 | 0.0000213 | 0.0004186 (0.0004153–0.0005170) | 0.01423 (0.01412–0.01758) |

## Cached assembly stress trials

One or two concurrent FFmpeg processes. Wall time, CPU, RAM and scratch cover the entire batch.
File size and list-rate scenario cover one output. The shot cache is already populated.

| Input | Mode | s × workers | Wall s | CPU s | RSS MiB | Scratch MiB | MP4 MiB | USD | THB |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Classic | legacy | 30 × 1 | 1.05 (1.04–1.79) | 0.43 (0.42–0.44) | 48.86 (48.54–49.22) | 7.18 | 7.18 | 0.0004926 | 0.01675 |
| Classic | legacy | 60 × 1 | 3.10 (3.04–3.19) | 0.77 (0.69–0.77) | 49.50 (49.28–49.54) | 15.08 | 15.08 | 0.0010344 | 0.03517 |
| Classic | legacy | 90 × 1 | 3.25 (2.98–3.91) | 1.09 (1.08–1.17) | 49.39 (49.32–49.61) | 22.26 | 22.26 | 0.0015259 | 0.05188 |
| Classic | legacy | 120 × 1 | 6.48 (6.06–6.80) | 1.51 (1.33–1.88) | 49.84 (49.72–50.23) | 30.16 | 30.16 | 0.0020686 | 0.07033 |
| Classic | legacy | 30 × 2 | 2.31 (1.53–3.09) | 1.17 (0.68–1.49) | 97.88 (97.49–97.93) | 14.35 | 7.18 | 0.0004939 | 0.01679 |
| Classic | hybrid | 30 × 1 | 1.42 (0.89–1.54) | 0.45 (0.40–0.58) | 48.99 (48.91–49.20) | 7.70 | 7.70 | 0.0005286 | 0.01797 |
| Classic | hybrid | 60 × 1 | 2.74 (2.54–2.91) | 0.73 (0.65–0.79) | 49.36 (49.34–49.47) | 16.21 | 16.21 | 0.0011107 | 0.03776 |
| Classic | hybrid | 90 × 1 | 4.39 (3.76–4.61) | 1.16 (1.06–1.29) | 49.39 (49.38–49.49) | 23.91 | 23.91 | 0.0016390 | 0.05573 |
| Classic | hybrid | 120 × 1 | 6.72 (5.23–7.55) | 1.53 (1.34–1.57) | 50.16 (50.16–50.19) | 32.41 | 32.41 | 0.0022221 | 0.07555 |
| Classic | hybrid | 30 × 2 | 2.28 (2.10–2.55) | 0.91 (0.87–0.99) | 97.63 (97.62–97.79) | 15.40 | 7.70 | 0.0005287 | 0.01797 |
| Lemo | legacy | 30 × 1 | 3.58 (3.20–3.83) | 1.06 (1.00–1.09) | 49.81 (49.79–50.06) | 5.33 | 5.33 | 0.0003717 | 0.01264 |
| Lemo | legacy | 60 × 1 | 3.74 (2.87–6.96) | 1.84 (1.83–2.25) | 50.14 (49.98–50.34) | 10.40 | 10.40 | 0.0007234 | 0.02460 |
| Lemo | legacy | 90 × 1 | 5.61 (4.41–6.73) | 2.78 (2.60–2.83) | 50.28 (50.23–50.90) | 15.60 | 15.60 | 0.0010855 | 0.03691 |
| Lemo | legacy | 120 × 1 | 5.46 (5.09–5.73) | 3.51 (3.08–3.56) | 50.57 (50.56–50.58) | 20.89 | 20.89 | 0.0014516 | 0.04936 |
| Lemo | legacy | 30 × 2 | 1.85 (1.79–2.93) | 1.80 (1.77–2.13) | 99.64 (99.44–99.98) | 10.65 | 5.33 | 0.0003702 | 0.01259 |
| Lemo | hybrid | 30 × 1 | 4.03 (2.80–4.75) | 1.10 (1.00–1.26) | 49.68 (49.25–49.75) | 5.63 | 5.63 | 0.0003925 | 0.01335 |
| Lemo | hybrid | 60 × 1 | 3.46 (2.97–4.72) | 1.86 (1.83–1.92) | 50.17 (50.11–50.35) | 11.03 | 11.03 | 0.0007669 | 0.02608 |
| Lemo | hybrid | 90 × 1 | 5.88 (4.18–6.43) | 2.50 (2.42–2.87) | 50.39 (50.25–50.65) | 16.54 | 16.54 | 0.0011472 | 0.03900 |
| Lemo | hybrid | 120 × 1 | 5.90 (5.54–6.68) | 3.52 (3.27–3.73) | 50.29 (50.25–50.82) | 22.16 | 22.16 | 0.0015386 | 0.05231 |
| Lemo | hybrid | 30 × 2 | 2.45 (2.37–2.59) | 1.97 (1.85–2.09) | 99.62 (99.61–99.93) | 11.26 | 5.63 | 0.0003916 | 0.01331 |
| Parallax | legacy | 30 × 1 | 3.81 (3.70–4.97) | 1.27 (1.21–1.27) | 49.53 (49.32–49.55) | 6.07 | 6.07 | 0.0004241 | 0.01442 |
| Parallax | legacy | 60 × 1 | 9.19 (6.39–11.95) | 2.39 (2.06–2.51) | 49.81 (49.81–49.82) | 12.14 | 12.14 | 0.0008474 | 0.02881 |
| Parallax | legacy | 90 × 1 | 13.61 (11.81–14.96) | 3.62 (3.49–4.44) | 49.97 (49.91–50.14) | 18.21 | 18.21 | 0.0012715 | 0.04323 |
| Parallax | legacy | 120 × 1 | 17.96 (13.05–18.41) | 5.26 (5.06–5.75) | 50.89 (50.56–50.92) | 24.27 | 24.27 | 0.0016986 | 0.05775 |
| Parallax | legacy | 30 × 2 | 3.87 (3.67–3.89) | 2.50 (2.32–2.61) | 98.86 (98.37–99.24) | 12.14 | 6.07 | 0.0004239 | 0.01441 |
| Parallax | hybrid | 30 × 1 | 5.57 (4.96–5.81) | 1.21 (1.08–1.44) | 49.52 (48.89–49.89) | 8.12 | 8.12 | 0.0005636 | 0.01916 |
| Parallax | hybrid | 60 × 1 | 9.35 (8.09–19.63) | 2.69 (2.24–4.17) | 50.12 (49.82–50.16) | 16.23 | 16.23 | 0.0011285 | 0.03837 |
| Parallax | hybrid | 90 × 1 | 12.67 (11.45–16.81) | 3.50 (3.33–3.95) | 49.73 (49.45–49.98) | 24.35 | 24.35 | 0.0016896 | 0.05745 |
| Parallax | hybrid | 120 × 1 | 16.20 (12.57–16.56) | 5.12 (4.95–5.26) | 50.52 (50.19–50.52) | 32.46 | 32.46 | 0.0022551 | 0.07667 |
| Parallax | hybrid | 30 × 2 | 3.19 (2.91–4.28) | 2.63 (2.37–2.66) | 98.55 (98.53–98.77) | 16.23 | 8.12 | 0.0005639 | 0.01917 |

## Additional long adapter runs

Single trials. Timing starts with a silent local 1080p input and ends at the validated adapter output. Mux and decode checks follow measurement.

| Input | Seconds | Frames | Wall s | CPU s | Peak RSS MiB | Scratch MiB | Compute USD | Compute THB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| classic | 30 | 900 | 36.40 | 21.00 | 403.09 | 7.33 | 0.0002193 | 0.00746 |
| classic | 60 | 1800 | 69.08 | 45.25 | 395.36 | 15.49 | 0.0004539 | 0.01543 |
| classic | 90 | 2700 | 135.41 | 66.94 | 438.85 | 22.90 | 0.0007499 | 0.02550 |
| classic | 120 | 3600 | 174.83 | 100.35 | 414.12 | 31.04 | 0.0010604 | 0.03605 |

## Recovery

Three Classic retries from the same validated source checkpoint after an injected adapter timeout.
Second shot restored in 5.84 (5.68–6.20) seconds. With concatenation and AAC mux the interval was 7.45 (7.31–7.48) seconds.
