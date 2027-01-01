# Compatibility

This guide covers changes to scripts, add-ons and downstream builds.

## What is public

- **The script kit** (`@permitzip/bim-script`): every function in the
  generated [kit reference](reference/README.md) with the signature it shows,
  and every edit command `ctx.edit` takes ([commands](reference/commands.md)).
  `llms.txt` and `kitDeclarations()` are made from the same entries.
- **The sync protocol** (`packages/bim-sync/src/protocol-version.ts`):
  `PROTOCOL_VERSION`, the wire names in `PROTOCOL_FEATURES`, what a model
  server of a release advertises (`serverProtocol()`) and what a client reads
  (`clientProtocol()`).
- **Pack extension points** (`@permitzip/bim-pack`): `PACK_CONTRACT_VERSION`
  and every registered extension point's id, major version and label in
  `KNOWN_POINTS`. The add-on contract's full rules and changelog live in
  [Writing an add-on](ADD-ON-CONTRACT.md) and `packages/bim-pack/PACK-CONTRACT.md`.
- **Stored data**: the records a model saves.

Anything else a package exports is internal and may change in any release.

## Versions

Every package shares one version, and every green merge to `main` is a patch
release ([Releasing](RELEASING.md)).

- **Before kit 1.0:** a change that breaks a public kit function or command is
  called out in the pull request title and in the release notes.
- **From kit 1.0:** the kit follows semver. A breaking change needs a major
  release.
- Breaking means a script that worked can stop working: a function or command
  removed or renamed, a parameter removed or made required, an input it took
  refused, or a result field it read removed or changed in meaning. Adding a
  function, a command, an optional parameter or a result field is not
  breaking.

The kit currently follows the shared package version. There is no scheduled
1.0 release or separate version line.

## The sync protocol

- **Features are the unit of compatibility.** Peers exchange features in
  `hello` and `welcome`. A writer sends a newer shape only when the peer
  advertised the feature for it. Gated record shapes are named
  `schema:<kind>@<version>` (`recordFeature`).
- **Adding a feature never needs a version bump.** `PROTOCOL_VERSION` changes
  only when a peer that advertises nothing new can no longer talk to the
  server.
- **Withdrawing a feature** is deploying a server that no longer advertises
  it. The feature moves to `RETIRED_SERVER_FEATURES`, with the reason and its
  replacement, in the same change.
- Publishing a replacement does not retire a feature. Describe the migration
  path and the proposed retirement release in the pull request. There is
  currently no fixed number of releases after which removal is automatic.

### Large model downloads

A client that reads `model:welcome_parts` can also offer `model:welcome_gzip`
in `hello` when its socket accepts binary messages and it can decode gzip.
The editor, viewer and built-in agent use text for socket URLs on
`localhost`, its subdomains, `127.0.0.1` and `[::1]`. The client checks
the destination hostname because a reverse proxy can make remote clients
look local to the server.

Each binary message starts with the zero-based part index and part count
(two unsigned 32-bit integers in network byte order). The rest is one gzip
member with no optional header fields containing a UTF-8 fragment of
the authorized welcome JSON. Clients limit each inflated part to 1 MiB.
They reserve space for pending reads within a 512 MiB transfer budget,
decode concurrently and join fragments in order. A broken transfer
closes the connection.

The server sends these messages only for a large welcome. Other messages
and client requests stay text. A client or host without binary support
uses the existing text protocol. No WebSocket compression extension is
needed. The standalone model server continues to compress ordinary text
when the WebSocket extension is negotiated.

Someone watching the network can see compressed message sizes even when
the connection is encrypted. An editor who can also watch another
person’s traffic could change text in the model and compare download
sizes to confirm a guess about text they cannot read.

### Resuming a download

On reconnect, a client can offer `model:welcome_reuse` with
`model:welcome_gzip` and include `heldParts` in its hello. This is a list
of at most 384 strings of the form `sha384:` followed by 96 lowercase hex
digits. Each digest covers one gzip member, excluding the eight-byte
header. Clients omit the list if the hello would exceed 64 KiB.

The server authorizes and filters the complete welcome again. Only when
the exact member it would send matches a claim can it send the ASCII
digest in place of that member, following the same index and count.
Anything else travels in full. A host that ignores the list still works.

The client keeps up to 8 MiB of verified compressed parts in memory per
model session, including parts received before a disconnect. It checks
referenced members again before use. If one is missing or damaged it
clears the cache and reconnects without claims. Ending the session,
changing identity, access or area, or switching models or branches
discards the cache. Renewing an expiring token for the same person
keeps the parts. A model handoff (4001) or temporary access-check failure
(4002) also keeps them for the next authorized download. A denial always
clears them. Hosts must end the session when changing accounts.

For large models the sender groups adjacent fragments before compression
so more records fit in the bounded list of claims. Each claim still names
one complete gzip member by its full digest.

## Deprecation

Keep a deprecated kit function callable while scripts migrate. Name the
replacement and any planned removal in the release notes. The reference
currently has no deprecation marker and the kit has no published minimum
deprecation period. A removal is still a breaking change.

The legacy MCP tool families are deprecated in favour of the kit and stay
opt-in ([AGENTS.md](../AGENTS.md)). They have no removal date.

## Stored data

Readers stay tolerant forever. Stored ids are open strings: a reader keeps a
value it does not know, a writer is strict, and a newer server never breaks an
older browser ([CONTRIBUTING.md](../CONTRIBUTING.md)).

## The shape check

Three tests keep a snapshot of the public shape in git, so a public change
always shows in the pull request's diff:

| Test | Snapshot | Holds |
| --- | --- | --- |
| `packages/bim-script/__tests__/public-shape.test.ts` | `golden/kit-shape.txt` beside it | Each kit function's name and signature, and each edit command's type |
| `packages/bim-sync/__tests__/protocol-shape.test.ts` | `golden/protocol-shape.txt` beside it | `PROTOCOL_VERSION`, `PROTOCOL_FEATURES`, the served and read features, and the retired list |
| `packages/bim-pack/__tests__/pack-extension-shape.test.ts` | `golden/extension-points-shape.txt` beside it | `PACK_CONTRACT_VERSION` and each registered pack extension point's id, major version and label |

When any of them fails, the public shape changed. If you meant it, rewrite the
snapshots and commit them with your change:

```bash
UPDATE_GOLDEN=1 npx jest packages/bim-script/__tests__/public-shape.test.ts packages/bim-sync/__tests__/protocol-shape.test.ts packages/bim-pack/__tests__/pack-extension-shape.test.ts
```

Say in the pull request what changed and whether it breaks anything. A
feature dropped from `serverProtocol()` or `PROTOCOL_FEATURES` fails the
protocol test, and the rewrite refuses, until the feature is listed in
`RETIRED_SERVER_FEATURES`. CI also checks the snapshot on the receiving
branch before the pull request or merge group. This catches a feature that
vanished from both the code and the proposed snapshot. The first snapshot
establishes the baseline.

To turn snapshot changes between two git refs into a Markdown changelog
section (classifying additions, changes and removals, and flagging breaking or
potentially breaking changes), run:

```bash
node --import tsx tools/release/public-shape-changelog.ts --base <base-ref> --head <head-ref>
```

The snapshots do not cover the types the kit's signatures name, the fields of
each edit command, or features a model server adds only when it is configured
to serve them (beyond their names in `PROTOCOL_FEATURES`).
