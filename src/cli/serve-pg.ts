#!/usr/bin/env node
/**
 * Serves the API and the built inspector UI, on Postgres.
 *
 * ## Boot is now a sequence that can partially fail, and that is the point
 *
 * The SQLite server opened a file and was ready. This one has to reach a database
 * over a socket, check it can get enough connections, apply the schema, and
 * possibly import somebody's existing saves — any of which can fail, and the
 * failure modes are not equivalent:
 *
 *   - **No database at all** is fatal. There is nothing to serve.
 *   - **A failed world import is not.** This is the hazard with history: a
 *     deployed instance already crash-looped at boot once under
 *     `restart: unless-stopped` (see `resolveCurrentStory`'s comment in
 *     `store/world.ts`), and an importer that refuses to start the server because
 *     one world of five would not convert reproduces exactly that. So a failed
 *     import is reported loudly, recorded in `sqlite_import_log`, and the server
 *     starts anyway serving the worlds that did import. The unconverted `world.db`
 *     is left untouched on disk, so nothing is lost and `pnpm import-pg
 *     --reimport=<slug>` can retry after the cause is fixed.
 *
 * `--skip-import` exists for the same reason: an operator who has just watched an
 * import fail needs to be able to start the server *without* it retrying.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Db, applyRoles, assertRole, applySchemaAndMigrations, checkCapacity, connectionStringFromEnv } from '../db/pg.ts';
import { findSqliteWorlds, importSqliteWorlds } from '../db/import-sqlite.ts';
import { createWorld, listWorlds, worldFor } from '../store/index-pg.ts';
import { listStories } from '../store/world-pg.ts';
import { Engine } from '../loop/engine-pg.ts';
import { createApiServer } from '../server/api-pg.ts';
import { DEFAULT_PAID_CALL_LIMIT, paidCallLimitFromEnv } from '../server/rate-limit.ts';
import { buildImageRegistry, buildSwappableRegistry, loadConfig } from '../config/config.ts';
import { makeProseGate } from '../lint/gate.ts';
import { SetupService } from '../setup/service-pg.ts';
import { ConfigService } from '../config/service.ts';
import { secretsKeyFromEnv } from '../crypto/provider-secret.ts';
import { ProviderResolver } from '../providers/resolver-pg.ts';
import { IllustrationService } from '../illustration/service-pg.ts';
import { buildMcpAuth } from '../mcp/auth.ts';
import { resolveAuthConfig } from '../auth/config.ts';
import { pgPlayDeepeningResolver } from '../ingest/play-deepening.ts';

const args = process.argv.slice(2);
const portArg = args.find((a) => a.startsWith('--port='));
const port = Number(portArg?.split('=')[1] ?? process.env.PORT ?? 4317);
// Loopback-only by default: right for "my laptop", wrong inside a container, where
// 127.0.0.1 is the container's own namespace and unreachable through Docker's port
// mapping. `--host=0.0.0.0` (what the Dockerfile passes) opts into every interface.
const hostArg = args.find((a) => a.startsWith('--host='));
const host = hostArg?.split('=')[1] ?? process.env.HOST ?? '127.0.0.1';

const configArg = args.find((a) => a.startsWith('--config='))?.slice('--config='.length);
const configPath = configArg ?? 'fabulist.config.json';
const cfg = loadConfig(configPath);

const dataRootArg = args.find((a) => a.startsWith('--data-root='))?.slice('--data-root='.length);
const dataRoot = dataRootArg ?? process.env.DATA_ROOT ?? 'data';
mkdirSync(dirname(configPath), { recursive: true });
mkdirSync(join(dataRoot, 'images'), { recursive: true });

/**
 * How many connections this process will hold at peak.
 *
 * Two pools: play (serving turns) and ingest (one wiki crawl at a time). Small by
 * default because each connection is a Postgres *process* costing ~1.8 MB of server
 * memory — six of them is about 11 MB, where the previous default of 23 was ~41 MB
 * for concurrency a single-user instance never uses. A turn holds a connection only
 * while it queries, not while it waits on a model, so four goes further than it
 * looks. Raise `FABULIST_PG_POOL` for an instance with genuinely concurrent players.
 *
 * Checked against the server's `max_connections` *before* the pools are built,
 * because the failure without it is not a clear error: measured directly, 100
 * concurrent players plus one ingest against the default `max_connections=100`
 * produces `FATAL: sorry, too many clients already` on arbitrary requests, which
 * looks like random breakage rather than a capacity limit.
 */
const PLAY_POOL = Number(process.env.FABULIST_PG_POOL ?? 4);
const INGEST_POOL = 2;

// The localhost default is the server's alone: a dev server started with no
// configuration should still come up. The maintenance CLIs deliberately do not guess,
// because silently importing into the wrong database is worse than an error.
const connectionString = connectionStringFromEnv() ?? 'postgres://localhost:5432/fabulist';

/**
 * Three pools, one of them short-lived. `owner` connects as the login itself and
 * exists only for boot: reachability, capacity, schema, migrations and grants —
 * DDL that neither group role may run. It is closed before the server listens,
 * so it costs one connection for a few seconds. `play` and `ingest` are the two
 * the server keeps, and each assumes its group role (`SET ROLE`) on every
 * connection: `fabulist_play` cannot write canon, worlds or world access, so a
 * bug on the play path cannot corrupt another reader's world. Boot proves the
 * roles took (`assertRole`) and refuses to start otherwise.
 *
 * `FABULIST_DB_ROLES=off` (exactly that) runs both as the login instead, without
 * the separation: the way out for a login an administrator has not yet granted
 * the roles to.
 */
const rolesOn = process.env.FABULIST_DB_ROLES !== 'off';
const owner = new Db({ connectionString, kind: 'ingest', max: 1, applicationName: 'fabulist-owner' });
const play = new Db({ connectionString, kind: 'play', max: PLAY_POOL, ...(rolesOn ? { role: 'fabulist_play' as const } : {}) });
const ingest = new Db({ connectionString, kind: 'ingest', max: INGEST_POOL, ...(rolesOn ? { role: 'fabulist_ingest' as const } : {}) });

/**
 * Waits for the database to accept connections, rather than exiting the moment it
 * does not.
 *
 * Written after the first real deploy failed this way. The database container was
 * still initialising, `depends_on` gave up on it, and this process then exited — so
 * `restart: unless-stopped` turned a few seconds of ordinary startup into a restart
 * loop and a 502. The orchestration bug is fixed separately (a healthcheck missing
 * `start_interval`), but relying on perfect startup ordering was the deeper mistake:
 * a database that is briefly unavailable is a normal event, including on a restart or
 * a failover, and the right response is to wait a bounded time.
 *
 * Bounded, not forever: after `timeoutMs` this gives up so the failure is still
 * visible rather than a container that hangs pretending to be fine. Authentication
 * failures are *not* retried — a wrong password will never become right by waiting,
 * and looping on it would bury the specific hint printed below.
 */
async function waitForDatabase(db: Db, timeoutMs = 120_000): Promise<void> {
  const started = Date.now();
  let announced = false;
  for (;;) {
    try {
      await db.query('SELECT 1');
      if (announced) console.log(`database ready after ${((Date.now() - started) / 1000).toFixed(0)}s`);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Not worth retrying: credentials, or a database that does not exist. Both need
      // a human, and both are reported with a specific hint by the caller.
      if (/password authentication failed|does not exist|role .* does not exist/i.test(message)) throw err;
      if (Date.now() - started > timeoutMs) throw err;
      if (!announced) {
        console.log('waiting for the database to accept connections…');
        announced = true;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function boot(): Promise<void> {
  // 1. Reachability and capacity. Fatal only after waiting: a database that is still
  //    starting is an ordinary event, while too few connections is a real
  //    misconfiguration that would otherwise surface as a mid-turn failure for
  //    whichever player happens to exhaust the pool.
  try {
    await waitForDatabase(owner);
    const warning = await checkCapacity(owner, PLAY_POOL + INGEST_POOL + 1);
    if (warning) console.warn(`warning: ${warning}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`cannot reach Postgres at ${connectionString.replace(/:[^:@/]*@/, ':***@')}`);
    console.error(message);
    // A wrong password against a *bundled* Postgres almost always means one specific
    // thing, and the raw error does not say it: `POSTGRES_PASSWORD` is applied only
    // when the image initialises an empty data directory. Changing it afterwards
    // leaves the database with the original password and the app with the new one,
    // which reads as a mysterious auth failure. Hit this directly while testing the
    // bundled deployment, hence the hint rather than a comment nobody would find.
    if (/password authentication failed/i.test(message)) {
      console.error(
        'if this is the bundled Postgres: POSTGRES_PASSWORD only takes effect when the data directory is first ' +
          'created, so changing it later does not change the database. Either set it back, or change it in the ' +
          'database itself:  docker compose exec postgres psql -U fabulist -c "ALTER USER fabulist PASSWORD \'…\'"',
      );
    }
    console.error('set FABULIST_PG (or DATABASE_URL), and see deploy/pg-dev.sh for a local server');
    process.exit(1);
  }

  // 2. The current schema for fresh databases and ordered migrations for
  //    existing ones.
  //    As the owner: DDL and GRANTs are the login's to issue, not a group role's.
  await applySchemaAndMigrations(owner);
  await applyRoles(owner);
  const who = await owner.one<{ login: string; schema: string }>(
    'SELECT session_user AS login, current_schema() AS schema',
  );
  await owner.close();
  if (rolesOn) {
    await assertRole(play, who!);
    await assertRole(ingest, who!);
    console.log(`database roles: play pool as fabulist_play, ingest pool as fabulist_ingest (login ${who!.login})`);
  } else {
    console.warn(`database roles: FABULIST_DB_ROLES=off, every query runs as ${who!.login} without privilege separation`);
  }

  // 3. The automatic first-boot import.
  //
  //    A user who has been playing on SQLite should not have to run a command to
  //    keep their novels: they upgrade, restart, and their worlds are there. This
  //    runs on every boot but does nothing when there is nothing new — the log
  //    table records what has been imported, and the source file is renamed to
  //    `*.pre-pg` once it succeeds, so a second boot finds no candidates.
  if (!args.includes('--skip-import')) {
    const pending = findSqliteWorlds(dataRoot);
    if (pending.length) {
      console.log(`found ${pending.length} SQLite world(s) to import: ${pending.map((p) => p.slug).join(', ')}`);
      const report = await importSqliteWorlds(ingest, { dataRoot, log: (m) => console.log(`  ${m}`) });
      for (const w of report.imported) {
        console.log(
          `imported ${w.slug}: ${w.entities} canon entities, ${w.edges} edges, ${w.stories} stor${w.stories === 1 ? 'y' : 'ies'} in ${(w.ms / 1000).toFixed(1)}s`,
        );
      }
      for (const f of report.failed) {
        // Loud, and not fatal. See this file's header for why a failed import must
        // not stop the server: an instance that crash-loops on one bad world is
        // strictly worse than one serving the other four.
        console.error(`FAILED to import ${f.slug}: ${f.error}`);
        console.error(`  ${f.slug}'s world.db is untouched. Retry with: pnpm import-pg --reimport=${f.slug}`);
      }
      if (report.imported.length || report.failed.length) {
        console.log(`import finished in ${(report.ms / 1000).toFixed(1)}s`);
      }
    }
  }

  // 4. Somewhere to land. A fresh install gets an empty world so the wizard has
  //    somewhere to ingest into — the role `World.open` on a nonexistent path used
  //    to play.
  //
  //    Skipped when SQLite worlds are still waiting to be imported. `slugify('')` is
  //    `world`, so this placeholder claims that slug — and a real
  //    `data/worlds/world/world.db` then failed to import with
  //    `duplicate key value violates unique constraint "worlds_slug_key"`, recorded as
  //    `failed`, which blocks automatic retry. That is not hypothetical; it happened on
  //    the deployed instance, because an earlier boot created the placeholder while the
  //    import was failing for an unrelated reason.
  //
  //    The importer now also adopts an empty world holding its slug, so this is the
  //    second of two independent guards. Both are worth having: this one keeps the
  //    database clean, and that one recovers a database that is already dirty.
  const worlds = await listWorlds(play);
  if (!worlds.length) {
    const stillToImport = findSqliteWorlds(dataRoot);
    if (stillToImport.length) {
      console.log(
        `not creating a placeholder world: ${stillToImport.length} SQLite world(s) still to import ` +
          `(${stillToImport.map((w) => w.slug).join(', ')})`,
      );
    } else {
      const created = await createWorld(ingest, '');
      console.log(`created an empty world (${created.slug}) for the setup wizard`);
    }
  }

  const imagesDir = join(dataRoot, 'images');

  /**
   * The world for requests with no signed-in user.
   *
   * **Resolved per request, never cached.** A cached `World` is wrong here and it
   * cost a real bug: this was resolved once and refreshed on a 30-second timer, so
   * after `PUT /api/story/sources` added a second canon world the very next request
   * still read the one-world snapshot. The browser showed the checkbox snapping
   * back, the database was correct, and the write had returned 200 — a stale read
   * with no error anywhere. Caught by clicking the real control in a real browser,
   * which is the only place it was visible.
   *
   * `World.forStory` is two small queries and this path serves only login-off
   * requests, so resolving every time is cheap. A cache with a refresh interval is
   * precisely the shape whose failures this migration set out to remove.
   */
  const resolveWorld = () => worldFor(play, null, { imagesDir });

  const { registry, notes } = buildSwappableRegistry(cfg);
  const { registry: imageRegistry, notes: imageNotes } = buildImageRegistry(cfg);
  const configService = new ConfigService({ registry, imageRegistry, path: configPath });
  // Throws on a malformed FABULIST_SECRETS_KEY rather than booting with sealed keys silently unusable.
  const secretsKey = secretsKeyFromEnv(process.env);
  if (!secretsKey) console.log('sealed provider keys disabled (set FABULIST_SECRETS_KEY to 32 random bytes, base64)');
  const providerResolver = new ProviderResolver({
    db: play,
    server: registry,
    shareServerProvider: () => configService.get().shareServerProvider !== false,
    secretsKey,
  });
  for (const n of notes) console.log(n);
  if (cfg.profile === 'mock') console.log('tip: pnpm providers — the UI can switch profile without a restart');
  for (const n of imageNotes) console.log(n);

  const illustrations = new IllustrationService({ world: resolveWorld, providers: imageRegistry });
  const engine = new Engine({
    world: resolveWorld,
    db: play,
    ingestDb: ingest,
    providers: registry,
    deepening: pgPlayDeepeningResolver({ predeepenBetweenScenes: true }),
    // Live settings, so editing the blocklist affects the very next turn.
    proseGate: makeProseGate({ rewrite: true, live: () => configService.lintOptions() }),
  });

  const webRoot = existsSync('web/dist') ? 'web/dist' : undefined;
  if (!webRoot) console.log('web/dist not built; serving the API only (pnpm build:web)');

  // Ingest writes canon, so the setup service gets the ingest pool. This is the
  // grant boundary made concrete: `fabulist_play` has no write access to
  // `canon_entities`, so a bug in a play route cannot corrupt source material even
  // if it tries.
  const setup = new SetupService({ world: resolveWorld, db: ingest, providers: registry });

  // Through the setup service rather than `seedWorld(resolveWorld())`: that
  // world is on the play pool, which may not write canon, and the service
  // re-resolves it on the ingest pool (binding a canon world if the story has
  // none yet, which the direct call could not do and failed on).
  if (args.includes('--sample')) {
    await setup.useSample();
    console.log('seeded the Saint Verrow sample');
  }

  if (await setup.isFresh()) console.log('no canon yet - the UI will open the setup wizard');

  const stories = await listStories(play);
  console.log(`${worlds.length || 1} world(s), ${stories.length} stor${stories.length === 1 ? 'y' : 'ies'}`);

  const mcpAuth = buildMcpAuth();
  const mcpResourceUrl =
    process.env.MCP_RESOURCE_URL ?? (host === '127.0.0.1' ? `http://127.0.0.1:${port}/mcp` : undefined);
  if (mcpAuth && !mcpResourceUrl) {
    console.error(
      `MCP auth is configured (${mcpAuth.describe()}) but MCP_RESOURCE_URL is not set, and --host=${host} means there is no ` +
        `safe default to fall back to. Set MCP_RESOURCE_URL to the URL a remote client actually reaches (e.g. ` +
        `https://your-domain.example/mcp). /mcp will not be mounted until this is set.`,
    );
  } else if (mcpAuth && mcpResourceUrl) {
    console.log(mcpAuth.describe());
    console.log(`/mcp mounted at ${mcpResourceUrl}`);
  } else {
    console.log('/mcp not mounted (set MCP_OAUTH_ISSUER or MCP_DEV_TOKEN to enable it)');
  }

  // The OAuth redirect URI's origin comes from `AUTH_PUBLIC_ORIGIN` (or this
  // server's own loopback bind address in local dev) — see
  // `AuthConfig.callbackOrigin`; login behind a proxy without it refuses to
  // start rather than build the callback URL from an attacker-controllable
  // Host header.
  const authConfig = resolveAuthConfig(cfg, process.env, { host, port });
  console.log(
    authConfig
      ? authConfig.provider.describe()
      : 'login not required — loopback-only local mode (set AUTH_REQUIRE_LOGIN=true to change this)',
  );

  // Unset keeps the server's default, which meters signed-in non-admins whenever
  // login is on; a malformed value throws here rather than running unmetered.
  const paidCallLimit = paidCallLimitFromEnv(process.env);
  if (authConfig) {
    const effective = paidCallLimit === undefined ? DEFAULT_PAID_CALL_LIMIT : paidCallLimit;
    console.log(
      effective
        ? `paid calls: ${effective.burst} at once, then ${effective.perMinute}/min per signed-in user (admins unmetered)`
        : 'paid calls: not metered (FABULIST_PAID_CALLS_PER_MINUTE=0)',
    );
  }

  const server = createApiServer({
    world: resolveWorld,
    db: play,
    ingestDb: ingest,
    engine,
    webRoot,
    setup,
    registry,
    config: configService,
    illustrations,
    imageRegistry,
    dataRoot,
    imagesDir,
    providerResolver,
    mcpAuth: mcpAuth ?? undefined,
    mcpResourceUrl,
    authConfig: authConfig ?? undefined,
    ...(paidCallLimit !== undefined ? { paidCallLimit } : {}),
  });
  server.listen(port, host, () => {
    console.log(`fabulist on http://${host}:${port}`);
  });

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      server.close();
      void Promise.all([play.close(), ingest.close()]).finally(() => process.exit(0));
    });
  }
}

boot().catch((err) => {
  console.error('failed to start:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
