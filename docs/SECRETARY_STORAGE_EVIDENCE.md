# Native selected review-file storage observations

`secretary_mail_desk.py storage-evidence` uses the existing pinned archive root
and exact `--message`, `--thread`, `--sha256`, `--request-id` selection. It needs
no Gmail authorization. It accepts no host, device, topology or identifier
assertions. The native producer returns `secretary.archive-storage-evidence/v1`
with the complete existing review-restoration proof and a `storage` object.

The producer restores the selected current review graph through the existing
private-custody copy/reread/removal mechanism. Its internal post-restoration
callback retains every qualified source descriptor and the archive-root
descriptor. It reads their native Linux `mnt_id` and device numbers, resolves
them against `/proc/self/mountinfo` and checks the filesystem type of every
descriptor. For ext4 and XFS it starts from the mount's device number. OpenZFS
requires the complete pool observation below. Both paths traverse bounded
sysfs partition parents and block-device slaves. Partitions
collapse to whole disks; NVMe namespaces collapse to their PCIe controller's
serial, model and vendor. Local SCSI/ATA devices require a nonzero NAA/EUI WWID;
missing WWIDs never fall back to another identifier family. SCSI/USB bridges
explicitly identifying NVMe remain unqualified. Unknown drivers, virtual/fabric paths, logical RAID
models and missing, contradictory or weak identifiers remain unqualified.

The producer takes two kernel observations inside the same callback, with
existing source-byte/descriptor fences before, between and after them. Any
observation change removes all reported disk IDs. The kernel view and OS
account are trusted; this is no hardware attestation. Metadata is read only,
without commands, device writes or elevated privileges.

`storage.contract` is `secretary.archive-storage-topology/v1`; `scope` is
`selected-current-review-files-kernel-device-identities`. `files` and
`filesSha256` match the restoration's source-file count and complete file-set
hash. `observed_local_devices` contains 1–32 sorted, unique SHA-256 disk IDs
and no blockers. IDs use a fixed identifier namespace with no machine/path
salt, so aliases and matching identifiers across machines compare equally.
`unqualified` contains no disk IDs and at least one generic blocker code.
Raw paths, kernel metadata, models and serials stay inside the reader.

Every result keeps `physicalIndependenceAccepted: false`. These observations
establish neither physical independence nor a cleanup decision. The scope
covers only the selected current review files and archive root; the temporary
restoration destination, unreferenced/historical files, firmware honesty,
hypervisor hardware and enclosure/failure-domain guarantees are outside it.

Each sysfs traversal has at most 128 nodes, depth 16 and 32 slave entries or
physical IDs. Mount metadata has at most 8,192 rows and 4 MiB; individual sysfs
values have at most 512 bytes. Existing review/restoration source, file-count,
byte, MIME and custody bounds still apply. Unsupported or inaccessible native
metadata produces only an unqualified observation; invalid or changing source
bytes still refuse the restoration entirely. Source tests, installation and
real-instance acceptance remain separate evidence.

## OpenZFS on Linux

For each retained descriptor on a ZFS mount, only the kernel mount source
selects the filesystem and pool. The optional native
[py-libzfs](https://github.com/truenas/py-libzfs) binding opens the named
filesystem and active pool in a fresh context. A missing binding, access
refusal, snapshot or unsupported dataset name holds the observation. There is
no CLI fallback, cache file, saved inventory or caller-supplied device list.

The reader checks the active [OpenZFS vdev tree](https://github.com/openzfs/zfs/blob/master/include/sys/fs/zfs.h)
including pool and vdev GUIDs, online states and every child of disk, mirror
and RAID-Z configurations. A pool with spares, cache, separate logs,
allocation classes, replacements, file vdevs, unsupported shapes or unresolved
leaves stays unqualified. The tree is limited to 128 nodes, depth 16 and
32 children per parent. The same whole-disk and sysfs limits apply.

Each leaf must retain a local `/dev/disk/by-id/wwn-0x…` link, optionally to
a partition. Its NAA WWID must agree with the single underlying whole disk
observed by sysfs. Any additional persistent device link must agree on the
block number. A bare `/dev/sd…`, a pool GUID or a successful mirror job cannot
identify a disk. The union includes every leaf, even for a single selected
file. Duplicate disk leaves, mapping changes or a changed pool identity
invalidate the observation. Activity counters do not identify a pool.

## Windows observation boundary

The internal Win32 reader starts from retained handles. It checks the local
NTFS volume GUID, one stable [disk extent](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ns-winioctl-volume_disk_extents),
physical drive number, ATA/SAS/SATA transport and a single unambiguous
device-associated binary NAA or EUI in the
[storage identifier descriptor](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ns-winioctl-storage_device_id_descriptor).
It opens volume and drive handles with zero desired access. Each query is
limited to 64 KiB and the descriptor to 32 identifiers. Ambiguous identifiers,
spanned or virtual storage, NVMe, bridges and network shares remain unsupported.
The WWID hash uses the same namespace as Linux. Drive letters, paths and
serial-number fallbacks never become whole-device identities.

**Native Windows review restoration remains unavailable.** The current
producer requires Linux no-follow directory descriptors, private ownership,
atomic no-replace operations and a native machine identity. It returns
`SECRETARY_REVIEW_PACKET_UNSUPPORTED` when the required custody primitives
are missing, before observing storage. The internal reader cannot satisfy
or bypass this gate. A Linux-mounted Windows share remains unqualified.
Synthetic handle tests do not establish successful restoration on Windows.

## Core selected-set observation

`POST /api/secretary/history/storage-scope` takes 1–20 exact `sources`, a fresh
`observationId` and an optional expected fingerprint. The owner human surface
and existing family-pin restrictions apply. Caller input cannot choose a host,
archive root, device, supplied topology or acceptance outcome. The existing
operator-selected primary and mirror transports run the new native command;
an absent or unsupported reader has no fallback.

Core first observes the complete current message membership, then performs two
complete native storage passes over the selected set. Each copy must provide
its valid original/MIME/review-graph/restoration proof, with the topology bound
to that exact restored file count and hash. Both passes must agree. A final
common selected Core/privacy fence follows every native producer; no later
asynchronous evidence read follows it. The response is not an atomic snapshot.

The contract is `agentx.history-storage-scope/v1`. Metadata contains selected
references, Core member pins, native copy proofs and opaque device hashes.
Matching machine identities, shared device hashes, unequal copy content or any
unqualified topology hold the member. `distinct_kernel_devices_observed` names
only the absence of those observed blockers. It is not physical-independence
acceptance. Native failure or incomplete/changing evidence returns no partial
scope. Snapshot metadata is bounded to 1 MiB and uses `private, no-store`.

## Standalone private consumer

`native_history_storage_scope.capture(core, saved, scopes, review_restoration)`
consumes already verified native message-discovery receipts and the nested v9
review-restoration observation. It revalidates exact selected references,
retained check/pin hashes and revisions, then matches each newly observed copy
to its own verified v9 metadata. Two fresh HTTP observations must agree, with
strict schemas, types, nonces, ordered dates and recomputed coverage. Each
response is bounded to 2 MiB with a 1,200-second timeout and no automatic retry.

This is a standalone observation, not a new reconciliation CLI mode. Existing
v1–v14 reports retain their behavior. All four generic native gaps remain in
this storage observation, with `physicalIndependenceAccepted`,
`semanticAcceptance`, `approvalBound` and `executionAllowed` false,
`authenticatedPerson` null, `mailboxEffects` zero and cleanup blocked. It neither
installs a probe nor changes an instance or a mailbox.

Native integration tests use actual source FDs, archive/MIME/review readers,
temporary restoration, HTTP and disposable MongoDB. Their machine and sysfs/
mount metadata are explicitly synthetic; they qualify the code path, not the
installed disks. Namespace identities differ from physical-device identities;
see the [kernel NVMe ABI](https://docs.kernel.org/admin-guide/abi-stable.html).

The separate [selected preservation acceptance](SECRETARY_PRESERVATION_ACCEPTANCE.md)
binds these observations to the current human-confirmed review/Core restoration
and applies the approved native whole-device policy to global copy unions.
The raw storage-v1 contract retains its existing observation-only meaning.
