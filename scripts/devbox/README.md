# Development VM

Use this optional Debian 12 recipe to isolate coding tools from production.
Keep production secrets outside the VM. Take a hypervisor checkpoint for
recovery. Each coding tool retains its own permission settings.

## Create

1. Debian 12 netinst, no desktop: select only "SSH server" and "standard system
   utilities". Hyper-V: generation 2, Secure Boot template "Microsoft UEFI
   Certificate Authority", fixed memory (16 GB), 8 vCPU, 120 GB disk.
2. Copy this directory to the VM. Run `NODE_MAJOR=24 bash bootstrap.sh` as a
   regular user with sudo to select the repository's [.nvmrc](../../.nvmrc)
   major version. The script defaults to Node 26.
3. Follow the manual login steps it prints, then take a checkpoint.

## Boundaries

- Agents reach production only through `./agentx` and its runtime-deploy lease,
  never through raw `docker compose` on a production host.
- Credentials and agent logins stay in the VM. Do not copy `instance.env` or
  production keys into it.
- Use Core and the [heavy-work queue](../../docs/HEAVY_WORK_QUEUE.md) for
  live model checks on configured hosts. The VM needs no GPU.
