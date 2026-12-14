# Current extension boundary

Core can load explicitly configured local extension modules through
`trustedExtensionLoader` and its injected contracts. It is disabled by default.
Core registers Household, Data Toolbox, DiskX and GraphysX directly for the
`full` profile. Runtime bridges and printer vision have separate feature flags.
Use the loader for instance modules and keep reusable code in AgentX. See [ARCHITECTURE.md](ARCHITECTURE.md) for ownership.
