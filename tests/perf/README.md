# Performance harness (planned, not implemented yet)

No load test exists yet and no performance number has been measured.

Planned (acceptance test L):

- Target only the local demo provider. Never send load to a real provider.
- 30 or more seeded workspaces; runs with 5, 20 and 50 concurrent clients.
- Record throughput, latency percentiles and error counts from the actual run.
- After every run, execute the ledger reconciliation query and require zero differences.
