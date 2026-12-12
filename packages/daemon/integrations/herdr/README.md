# herdr's integration assets

These files are herdr's, unmodified: `src/integration/assets/` at herdr `e8d7d970`
(Apache-2.0; see `NOTICE`). They are what `integration install <target>` writes into
an agent's own configuration directory for the fifteen targets whose integration is
herdr's (`packages/daemon/src/integration/herdr-targets.ts`). Each reports to
`$HERDR_SOCKET_PATH` with herdr's API, which this daemon answers, so they run here as
they are. The Windows `.ps1` variants and herdr's tests are not copied.

`packages/daemon/src/integration/herdr-assets.ts` is generated from this directory by
`node scripts/generate-integration-assets.mjs`. Edit nothing here by hand: to take a
newer herdr, copy the files again and rerun the script.
