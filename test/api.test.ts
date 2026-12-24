import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkOS } from '@workos-inc/node';
import { CurrentStory, CurrentWorld, World } from '../src/store/index.ts';
import { createWorldFile, pathsFor } from '../src/store/worlds.ts';
import { seedWorld } from '../src/seed/verrow.ts';
import { MockProvider } from '../src/providers/mock.ts';
import { ProviderRegistry } from '../src/providers/provider.ts';
import { Engine } from '../src/loop/engine.ts';
import { splitSceneAtTurn } from '../src/loop/history.ts';
import { HistoryStore } from '../src/store/history.ts';
import { createApiServer } from '../src/server/api.ts';
import type { AuthConfig } from '../src/auth/config.ts';
import { SESSION_COOKIE } from '../src/auth/config.ts';
import { createWorkosProvider } from '../src/auth/workos-provider.ts';
import { MockImageProvider } from '../src/providers/mockImage.ts';
import { SwappableImageRegistry } from '../src/providers/image.ts';

async function withServer(fn: (base: string, world: World) => Promise<void>) {
  const world = World.open(':memory:');
  seedWorld(world);
  const engine = new Engine({ world, providers: new ProviderRegistry(new MockProvider()) });
  const server = createApiServer({ world, engine });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, world);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    world.close();
  }
}

/**
 * Same shape, but with a real `CurrentStory` behind the server, so the
 * story-management routes (switch, in particular) can actually be exercised
 * end to end rather than against a server that always resolves the one
 * `World` it was constructed with.
 */
async function withMultiStoryServer(fn: (base: string, world: World, currentStory: CurrentStory) => Promise<void>) {
  const world = World.open(':memory:');
  seedWorld(world);
  const currentStory = new CurrentStory(world.db, world.storyId);
  const engine = new Engine({ world: () => currentStory.world(), providers: new ProviderRegistry(new MockProvider()) });
  const server = createApiServer({ world: () => currentStory.world(), engine, currentStory });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, world, currentStory);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    world.close();
  }
}

const get = async (base: string, path: string) => {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json() };
};
const send = async (base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
};
/** Same as `send`, plus a session cookie \u2014 for the admin-gated world-upload tests below, where login is on and every setup call needs a real identity to get past the session gate. */
const sendAs = async (base: string, cookie: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${encodeURIComponent(cookie)}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
};


test('state endpoint reports the world at a glance', async () => {
  await withServer(async (base) => {
    const { status, body } = await get(base, '/api/state');
    assert.equal(status, 200);
    const s = body as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(s.session as Record<string, unknown>).sort(),
      ['currentLocationId', 'knobs', 'playerCharacterId', 'scene', 'style', 'turn'],
      'session payload should expose play state only',
    );
    assert.equal((s.session as { scene: number }).scene, 1);
    assert.ok((s.counts as { entities: number }).entities > 15);
    assert.ok((s.threads as unknown[]).length >= 3);
  });
});

test('state endpoint uses the app name when a world has no title', async () => {
  await withServer(async (base, world) => {
    world.db.prepare(`DELETE FROM meta WHERE key = 'worldTitle'`).run();

    const { status, body } = await get(base, '/api/state');
    assert.equal(status, 200);
    assert.equal((body as { worldTitle: string }).worldTitle, 'Fabulist');
  });
});

test('graph endpoint filters by layer so canon is distinguishable', async () => {
  await withServer(async (base) => {
    const all = await get(base, '/api/graph');
    const canon = await get(base, '/api/graph?layer=canon');
    assert.ok((all.body as { entities: unknown[] }).entities.length > 0);
    assert.ok((canon.body as { entities: unknown[] }).entities.length > 0);
    const edges = (all.body as { edges: Array<{ subject: string; object: string }> }).edges;
    const ids = new Set((all.body as { entities: Array<{ id: string }> }).entities.map((e) => e.id));
    assert.ok(edges.every((e) => ids.has(e.subject) && ids.has(e.object)), 'no dangling edges in the view');
  });
});

test('entity endpoint returns the sheet, both edge directions, and knowledge', async () => {
  await withServer(async (base) => {
    const { status, body } = await get(base, '/api/entity/char:brother-anselm');
    assert.equal(status, 200);
    const b = body as Record<string, unknown>;
    assert.ok(b.sheet, 'sheet included');
    assert.ok((b.edgesOut as unknown[]).length > 0);
    assert.ok((b.edgesIn as unknown[]).length > 0);
    assert.ok((b.knowledge as unknown[]).length > 0, 'epistemic state is inspectable');
    assert.ok((b.relationshipsToward as unknown[]).length > 0, 'asymmetry is visible');
  });
});

test('unknown entity is a 404, not a silent empty object', async () => {
  await withServer(async (base) => {
    const { status } = await get(base, '/api/entity/char:nobody');
    assert.equal(status, 404);
  });
});

test('playing a turn through the api commits and reports what it set in motion', async () => {
  await withServer(async (base, world) => {
    const { status, body } = await send(base, 'POST', '/api/play', { input: 'i hide the psalter under the loose flag' });
    assert.equal(status, 200);
    const b = body as { outcome: { kind: string }; seeded: number; tick: unknown };
    assert.equal(b.outcome.kind, 'narrated');
    assert.equal(world.chronicle.turns().length, 1);
    assert.ok(typeof b.seeded === 'number', 'reports how many consequences were seeded');
    assert.ok(b.tick !== null, 'and what the queue did');
    const turn = world.chronicle.turns()[0]!;
    const checkpoint = world.history.checkpointForTurn(turn.id);
    assert.ok(checkpoint, 'a committed turn receives an exact history checkpoint');
    const origins = (world.db.prepare('SELECT origin FROM history_checkpoints WHERE story_id = ? ORDER BY position').all(world.storyId) as Array<{ origin: string | null }>).map((row) => row.origin);
    assert.deepEqual(origins, ['story:start', 'turn:server', 'tool:consequences']);

    const style = await send(base, 'PUT', '/api/style', { register: 'plain' });
    assert.equal(style.status, 200);
    assert.deepEqual(world.history.checkpointForTurn(turn.id), checkpoint, 'authoring checkpoints do not replace turn checkpoints');
  });
});

test('a vow breach returns the interrupt without committing', async () => {
  await withServer(async (base, world) => {
    const { body } = await send(base, 'POST', '/api/play', { input: 'i stab the captain' });
    const b = body as { outcome: { kind: string; interrupt?: { options: unknown[] } } };
    assert.equal(b.outcome.kind, 'interrupted');
    assert.ok((b.outcome.interrupt?.options.length ?? 0) >= 4, 'the player is offered routes');
    assert.equal(world.chronicle.turns().length, 0, 'nothing was written');
  });
});

test('the same input with an override goes through', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i stab the captain' });
    const { body } = await send(base, 'POST', '/api/play', { input: 'i stab the captain', overrideIntegrity: true });
    assert.equal((body as { outcome: { kind: string } }).outcome.kind, 'narrated');
    assert.equal(world.cast.get('char:brother-anselm')?.contract.vows[0]?.broken, true);
  });
});

test('empty input is rejected', async () => {
  await withServer(async (base) => {
    const { status } = await send(base, 'POST', '/api/play', { input: '   ' });
    assert.equal(status, 400);
  });
});

test('play rejects structurally invalid input instead of throwing in the handler', async () => {
  await withServer(async (base) => {
    const wrongInput = await send(base, 'POST', '/api/play', { input: 42 });
    assert.equal(wrongInput.status, 400);
    const wrongOverride = await send(base, 'POST', '/api/play', { input: 'wait', overrideIntegrity: 'yes' });
    assert.equal(wrongOverride.status, 400);
  });
});

test('a directive returns the recalculation diff rather than moving things silently', async () => {
  await withServer(async (base) => {
    const { status, body } = await send(base, 'POST', '/api/directive', {
      text: 'turn this toward the captain searching the lower cells',
      strength: 'push',
    });
    assert.equal(status, 200);
    const b = body as { diff: { raisedThreads: string[]; raisedThreadTitles: string[] } };
    assert.ok(b.diff.raisedThreads.length > 0, 'something actually moved');
    assert.ok(b.diff.raisedThreadTitles.every((t) => typeof t === 'string' && t.length > 0), 'named, not just ids');
  });
});

test('creating a thread by hand is the fix for tension the extractor never wrote', async () => {
  await withServer(async (base, world) => {
    const before = world.threads.all().length;
    const { status, body } = await send(base, 'POST', '/api/threads', {
      title: 'who told the garrison',
      stakes: 'Anselm hangs if it traces back to him',
    });
    assert.equal(status, 200);
    const thread = body as { id: string; title: string; tension: number; status: string };
    assert.equal(thread.title, 'who told the garrison');
    assert.equal(thread.tension, 0.5, 'default tension, same as the schema default');
    assert.equal(thread.status, 'open');
    assert.equal(world.threads.all().length, before + 1);
  });
});

test('creating a thread with no title is refused, not silently defaulted', async () => {
  await withServer(async (base) => {
    const { status } = await send(base, 'POST', '/api/threads', { stakes: 'no title given' });
    assert.equal(status, 400);
  });
});

test('a thread can be retitled and closed by hand, the two moves §11 calls out as missing', async () => {
  await withServer(async (base, world) => {
    const thread = world.threads.all()[0]!;
    const { status, body } = await send(base, 'PUT', `/api/thread/${encodeURIComponent(thread.id)}`, {
      title: 'renamed by hand',
      status: 'resolved',
    });
    assert.equal(status, 200);
    const b = body as { title: string; status: string };
    assert.equal(b.title, 'renamed by hand');
    assert.equal(b.status, 'resolved');
    assert.equal(world.threads.get(thread.id)?.status, 'resolved');
  });
});

test('updating an unknown thread 404s rather than silently doing nothing', async () => {
  await withServer(async (base) => {
    const { status } = await send(base, 'PUT', '/api/thread/thread%3Anonexistent', { title: 'x' });
    assert.equal(status, 404);
  });
});

test('locking a sheet field makes it survive an AI update', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/sheet/char:brother-anselm/lock', { path: 'condition.mood' });
    const sheet = world.cast.get('char:brother-anselm')!;
    assert.ok(sheet.locks.includes('condition.mood'));
    world.cast.updateCondition('char:brother-anselm', { mood: 'euphoric' });
    assert.equal(world.cast.get('char:brother-anselm')?.condition.mood, sheet.condition.mood);

    await send(base, 'POST', '/api/sheet/char:brother-anselm/lock', { path: 'condition.mood', locked: false });
    assert.ok(!world.cast.get('char:brother-anselm')!.locks.includes('condition.mood'));
  });
});

/**
 * §11's "sheets are not editable, including vows — which is odd, because
 * the vow list is the one thing the integrity gate actually enforces". The
 * route (`PUT /api/sheet/:id`) already existed; this exercises the exact
 * shape the new `SheetEditor` UI sends.
 */
test('a sheet\u2019s contract, identity and voice are editable through the api \u2014 including vows', async () => {
  await withServer(async (base, world) => {
    const before = world.cast.get('char:brother-anselm')!;
    const { status, body } = await send(base, 'PUT', '/api/sheet/char:brother-anselm', {
      contract: {
        ...before.contract,
        vows: [...before.contract.vows, { id: 'vow:new', text: 'never lie to Tem', rank: 5, broken: false, brokenScene: null }],
        breakingPoint: 'if Tem is hurt for it',
      },
      identity: { ...before.identity, secrets: [...before.identity.secrets, 'kept the psalter hidden'] },
      voice: { ...before.voice, never: [...before.voice.never, 'raise his voice'] },
    });
    assert.equal(status, 200);
    const b = body as typeof before;
    assert.ok(b.contract.vows.some((v) => v.text === 'never lie to Tem'), 'a vow can be added by hand');
    assert.equal(b.contract.breakingPoint, 'if Tem is hurt for it');
    assert.ok(b.identity.secrets.includes('kept the psalter hidden'));
    assert.ok(b.voice.never.includes('raise his voice'));

    const stored = world.cast.get('char:brother-anselm')!;
    assert.ok(stored.contract.vows.some((v) => v.text === 'never lie to Tem'), 'persisted, not just echoed');
  });
});

test('editing a sheet that does not exist is a 404, not a silent no-op', async () => {
  await withServer(async (base) => {
    const { status } = await send(base, 'PUT', '/api/sheet/char%3Anonexistent', { identity: {} });
    assert.equal(status, 404);
  });
});

test('style and knobs round-trip through the api', async () => {
  await withServer(async (base, world) => {
    const style = await send(base, 'PUT', '/api/style', { genreLens: 'noir', pov: 'first', sceneTarget: 500 });
    assert.equal((style.body as { genreLens: string }).genreLens, 'noir');
    assert.equal(world.session.get().style.pov, 'first');
    assert.equal(world.session.get().style.register, 'plain', 'untouched fields are preserved');

    const knobs = await send(base, 'PUT', '/api/knobs', { characterStrictness: 'iron', danger: 0.9 });
    assert.equal((knobs.body as { characterStrictness: string }).characterStrictness, 'iron');
    assert.equal(world.session.get().knobs.propagationDepth, 3, 'other knobs unchanged');
  });
});

test('mutation contracts reject invalid enums, ranges, and unknown fields', async () => {
  await withServer(async (base, world) => {
    const thread = world.threads.all()[0]!;
    const before = world.session.get();
    const responses = await Promise.all([
      send(base, 'POST', '/api/threads', { title: 'bad tension', tension: 2 }),
      send(base, 'PUT', `/api/thread/${encodeURIComponent(thread.id)}`, { status: 'forgotten' }),
      send(base, 'POST', '/api/directive', { text: 'go somewhere', strength: 'absolute' }),
      send(base, 'PUT', '/api/style', { pov: 'cinematic' }),
      send(base, 'PUT', '/api/knobs', { danger: -0.1 }),
      send(base, 'PUT', '/api/knobs', { danger: 0.4, typo: true }),
    ]);
    assert.deepEqual(responses.map((response) => response.status), [400, 400, 400, 400, 400, 400]);
    assert.deepEqual(world.session.get().style, before.style);
    assert.deepEqual(world.session.get().knobs, before.knobs);
    assert.equal(world.threads.get(thread.id)?.status, thread.status);
  });
});

test('pinned prose survives a re-render attempt', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    const turn = world.chronicle.turns()[0]!;
    await send(base, 'POST', `/api/turn/${encodeURIComponent(turn.id)}/pin`, { pinned: true });
    world.chronicle.setProse(turn.id, 'something worse');
    assert.equal(world.chronicle.getTurn(turn.id)?.bookProse, turn.bookProse);
  });
});

test('the suggest endpoint returns next-step options and writes nothing', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i keep copying' });
    const turnsBefore = world.chronicle.turns().length;

    const res = await send(base, 'POST', '/api/suggest', {});
    assert.equal(res.status, 200);
    const { options } = res.body as { options: string[] };
    assert.ok(Array.isArray(options) && options.length > 0);
    assert.equal(world.chronicle.turns().length, turnsBefore, 'asking for options is not a turn');
  });
});

test('the regenerate endpoint rewrites prose without touching the committed delta', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i keep copying' });
    const turn = world.chronicle.turns()[0]!;
    const eventsBefore = world.chronicle.events().length;

    const res = await send(base, 'POST', `/api/turn/${encodeURIComponent(turn.id)}/regenerate`, {});
    assert.equal(res.status, 200);
    assert.ok((res.body as { bookProse: string }).bookProse.length > 0);
    assert.equal(world.chronicle.events().length, eventsBefore, 'no new event from a reroll');
    assert.deepEqual(world.chronicle.getTurn(turn.id)!.delta, turn.delta, 'what happened did not change');
  });
});

test('the regenerate endpoint refuses a pinned turn with 409, not a silent no-op', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i keep copying' });
    const turn = world.chronicle.turns()[0]!;
    await send(base, 'POST', `/api/turn/${encodeURIComponent(turn.id)}/pin`, { pinned: true });

    const res = await send(base, 'POST', `/api/turn/${encodeURIComponent(turn.id)}/regenerate`, {});
    assert.equal(res.status, 409);
    assert.equal(world.chronicle.getTurn(turn.id)?.bookProse, turn.bookProse, 'prose unchanged');
  });
});

test('the regenerate endpoint 404s on an unknown turn id', async () => {
  await withServer(async (base) => {
    const res = await send(base, 'POST', '/api/turn/turn%3Adoes-not-exist/regenerate', {});
    assert.equal(res.status, 404);
  });
});

test('the book endpoint returns both registers per turn', async (t) => {
  await withServer(async (base) => {
    await send(base, 'POST', '/api/play', { input: 'i tell tem to fetch water' });
    const { body } = await get(base, '/api/book');
    const turns = (body as { turns: Array<{ rawInput: string; bookProse: string }> }).turns;
    assert.equal(turns.length, 1);
    assert.match(turns[0]!.rawInput, /fetch water/, 'the note survives');
    assert.ok(turns[0]!.bookProse.length > 0, 'and the prose exists alongside it');
    assert.equal((turns[0] as { origin?: string | null }).origin, 'turn:server', 'the rollback picker can show who wrote it');
  });

  await t.test('book and timeline expose split turns in their derived scenes', async () => {
    await withServer(async (base, world) => {
      for (let turn = 0; turn < 4; turn++) await send(base, 'POST', '/api/play', { input: `i act ${turn}` });
      const turns = world.chronicle.turns();
      splitSceneAtTurn(world, turns[2]!.id);

      const book = (await get(base, '/api/book')).body as {
        turns: Array<{ id: string; scene: number; chapter: number; turn: number; historyPosition: number | null; eligible: boolean; startsScene: boolean }>;
      };
      assert.deepEqual(book.turns.map(({ scene }) => scene), [1, 1, 2, 2]);
      assert.deepEqual(book.turns.map(({ chapter, turn }) => [chapter, turn]), [[1, 1], [1, 2], [1, 3], [1, 4]], 'book provides stable chapter-turn labels');
      assert.ok(
        book.turns.every((turn, index) => typeof turn.historyPosition === 'number' && (index === 0 || turn.historyPosition > book.turns[index - 1]!.historyPosition!)),
        'book positions remain immutable ordering metadata even when authoring checkpoints are interleaved',
      );
      assert.equal(book.turns[2]?.startsScene, true);
      assert.ok(book.turns.every((turn) => turn.eligible));

      const limitedBook = (await get(base, '/api/book?limit=2')).body as {
        turns: Array<{ id: string }>;
        nextOffset: number | null;
      };
      assert.deepEqual(limitedBook.turns.map((turn) => turn.id), turns.slice(0, 2).map((turn) => turn.id));
      assert.equal(limitedBook.nextOffset, 2);
      const secondBookPage = (await get(base, '/api/book?offset=2&limit=2')).body as {
        turns: Array<{ id: string }>;
        nextOffset: number | null;
      };
      assert.deepEqual(secondBookPage.turns.map((turn) => turn.id), turns.slice(2).map((turn) => turn.id));
      assert.equal(secondBookPage.nextOffset, null);

      const timeline = (await get(base, '/api/timeline')).body as {
        currentScene: number;
        scenes: Array<{
          scene: number; chapter: number; turnCount: number; eligibleTurnCount: number;
          boundary: { turnId: string; chapter: number; turn: number; label: string } | null;
        }>;
      };
      assert.equal(timeline.currentScene, 2);
      assert.deepEqual(timeline.scenes.filter((scene) => scene.turnCount).map((scene) => [scene.scene, scene.turnCount]), [[1, 2], [2, 2]]);
      assert.deepEqual(timeline.scenes.filter((scene) => scene.turnCount).map((scene) => scene.eligibleTurnCount), [2, 2]);
      assert.deepEqual(
        timeline.scenes.find((scene) => scene.scene === 2)?.boundary,
        { turnId: turns[2]!.id, chapter: 1, turn: 3, label: '1-3' },
        'timeline boundaries use the full canonical layout, not the paged book response',
      );
    });
  });
});

test('book and timeline keep split-range metadata separate from later raw scenes', async () => {
  await withServer(async (base, world) => {
    for (let turn = 0; turn < 5; turn++) await send(base, 'POST', '/api/play', { input: `i act ${turn}` });
    const turns = world.chronicle.turns();
    splitSceneAtTurn(world, turns[3]!.id);
    world.session.set({ scene: 3, turn: 0 });
    await send(base, 'POST', '/api/play', { input: 'i begin the next raw scene' });
    await send(base, 'POST', '/api/play', { input: 'i continue the next raw scene' });

    await send(base, 'POST', '/api/compact', { scene: 2, force: true });
    await send(base, 'POST', '/api/compact', { scene: 3, force: true });
    const book = (await get(base, '/api/book')).body as { scenes: Array<{ scene: number; summary: string }> };
    const timeline = (await get(base, '/api/timeline')).body as { scenes: Array<{ scene: number; summary: string; turnCount: number }> };
    assert.ok(book.scenes.find((scene) => scene.scene === 2)?.summary, 'child range owns its summary');
    assert.ok(book.scenes.find((scene) => scene.scene === 3)?.summary, 'later raw scene owns its summary');
    assert.equal(timeline.scenes.find((scene) => scene.scene === 2)?.turnCount, 2);
    assert.equal(timeline.scenes.find((scene) => scene.scene === 3)?.turnCount, 2);
  });
});

test('GET /api/export downloads the book as markdown by default, with a content-disposition filename', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    const res = await fetch(`${base}/api/export`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/markdown/);
    assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="saint-verrow\.md"/);
    const text = await res.text();
    assert.match(text, /^# Saint Verrow/);
    const turn = world.chronicle.turns()[0]!;
    assert.ok(text.includes(turn.bookProse.trim()));
  });
});

test('GET /api/export?format=text downloads the plain-text variant', async () => {
  await withServer(async (base) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    const res = await fetch(`${base}/api/export?format=text`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/plain/);
    assert.match(res.headers.get('content-disposition') ?? '', /\.txt"/);
    const text = await res.text();
    assert.ok(!text.includes('#'), 'no literal markdown heading syntax');
  });
});

test('GET /api/export on an empty book still returns 200 with a valid title page', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/export`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /^# Saint Verrow/);
  });
});

test('causality endpoint links acts to what they seeded', async () => {
  await withServer(async (base) => {
    await send(base, 'POST', '/api/play', { input: 'i hide the psalter and lie to the prior about it' });
    await send(base, 'POST', '/api/tick');
    const { body } = await get(base, '/api/causality');
    const b = body as { nodes: unknown[]; links: Array<{ kind: string }> };
    assert.ok(b.nodes.length > 0);
    if (b.links.length) assert.ok(b.links.some((l) => l.kind === 'seeds'), 'the chain is drawable');
  });
});

test('facts endpoint exposes who knows what, including partial knowledge', async () => {
  await withServer(async (base) => {
    const { body } = await get(base, '/api/facts');
    const facts = body as Array<{ text: string; knowers: Array<{ level: string; name: string }> }>;
    assert.ok(facts.length >= 3);
    const route = facts.find((f) => /over the pass/.test(f.text))!;
    assert.ok(route.knowers.some((k) => k.level === 'knows'));
    assert.ok(route.knowers.some((k) => k.level === 'suspects'), 'suspicion is distinct from knowledge');
  });
});

test('granting knowledge is the fix for the natural authoring move: an NPC who should react but cannot yet', async () => {
  await withServer(async (base, world) => {
    const fact = world.chronicle.facts().find((f) => /over the pass/.test(f.text))!;
    assert.ok(!world.chronicle.knows('char:novice-tem', fact.id), 'not a knower yet, so the grant is meaningful');

    const { status, body } = await send(base, 'POST', `/api/fact/${encodeURIComponent(fact.id)}/knowledge`, {
      entityId: 'char:novice-tem',
      level: 'knows',
    });
    assert.equal(status, 200);
    const knowers = (body as { knowers: Array<{ entityId: string; level: string }> }).knowers;
    assert.ok(knowers.some((k) => k.entityId === 'char:novice-tem' && k.level === 'knows'));
    assert.ok(world.chronicle.knows('char:novice-tem', fact.id));
  });
});

test('granting knowledge with a bad level is a 400, not a silent write of the wrong thing', async () => {
  await withServer(async (base) => {
    const { body: facts } = await get(base, '/api/facts');
    const fact = (facts as Array<{ id: string }>)[0]!;
    const { status } = await send(base, 'POST', `/api/fact/${encodeURIComponent(fact.id)}/knowledge`, {
      entityId: 'char:novice-tem',
      level: 'definitely',
    });
    assert.equal(status, 400);
  });
});

test('granting knowledge of a fact that does not exist 404s rather than throwing', async () => {
  await withServer(async (base) => {
    const { status } = await send(base, 'POST', '/api/fact/fact%3Anonexistent/knowledge', {
      entityId: 'char:novice-tem',
      level: 'knows',
    });
    assert.equal(status, 404);
  });
});

test('revoking knowledge is the undo: back to never told, not a fourth level', async () => {
  await withServer(async (base, world) => {
    const fact = world.chronicle.facts().find((f) => /over the pass/.test(f.text))!;
    assert.ok(world.chronicle.knows('char:brother-anselm', fact.id));

    const { status, body } = await send(base, 'DELETE', `/api/fact/${encodeURIComponent(fact.id)}/knowledge/char:brother-anselm`);
    assert.equal(status, 200);
    const knowers = (body as { knowers: Array<{ entityId: string }> }).knowers;
    assert.ok(!knowers.some((k) => k.entityId === 'char:brother-anselm'));
    assert.equal(world.chronicle.knowledgeOf('char:brother-anselm').find((k) => k.factId === fact.id), undefined);
  });
});

test('search finds entities by loose name', async () => {
  await withServer(async (base) => {
    const { body } = await get(base, '/api/search?q=sered');
    assert.ok((body as unknown[]).length > 0);
  });
});

test('compaction can be triggered and reports what it summarised', async () => {
  await withServer(async (base, world) => {
    // Two turns in scene 1, then move on so scene 1 counts as closed.
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    await send(base, 'POST', '/api/play', { input: 'i check the door' });
    world.session.set({ scene: 2, turn: 0 });

    const { status, body } = await send(base, 'POST', '/api/compact', {});
    assert.equal(status, 200);
    assert.deepEqual((body as { scenesSummarised: number[] }).scenesSummarised, [1]);
    const summary = world.chronicle.scenes().find((s) => s.scene === 1)?.summary;
    assert.ok(summary && /char:/.test(summary), 'the summary keeps ids so the graph stays walkable');
  });
});

test('branching an in-memory save is refused rather than silently doing nothing', async () => {
  await withServer(async (base) => {
    const { status, body } = await send(base, 'POST', '/api/branch', { atScene: 2, toPath: '/tmp/nope.db' });
    assert.equal(status, 400);
    assert.match((body as { error: string }).error, /in-memory/);
  });
});

test('the local server refuses other websites: no wildcard CORS, a foreign Origin or a cross-site fetch is 403', async () => {
  await withServer(async (base) => {
    const own = await fetch(`${base}/api/book`, { headers: { origin: base } });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('access-control-allow-origin'), base, 'its own origin, never *');
    await own.arrayBuffer();

    const foreign = await fetch(`${base}/api/book`, { headers: { origin: 'https://evil.example' } });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.headers.get('access-control-allow-origin'), null);
    await foreign.arrayBuffer();

    const preflight = await fetch(`${base}/api/branch`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    assert.equal(preflight.status, 403);
    await preflight.arrayBuffer();

    const crossSite = await send(base, 'POST', '/api/branch', { atScene: 1, toPath: 'x.db' }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.status, 403);
  });
});

test('a login-off server refuses a rebound DNS name but answers localhost and IP literals', async () => {
  await withServer(async (base) => {
    const { port } = new URL(base);
    const statusFor = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/api/book', headers: { host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
    assert.equal(await statusFor('attacker.example'), 403, 'DNS rebinding arrives with the attacker’s own name');
    assert.equal(await statusFor(`attacker.example:${port}`), 403);
    for (const ok of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `192.168.1.5:${port}`]) {
      assert.equal(await statusFor(ok), 200, ok);
    }
  });
});

test('branch requires both a scene and a destination', async () => {
  await withServer(async (base) => {
    const { status } = await send(base, 'POST', '/api/branch', { atScene: 2 });
    assert.equal(status, 400);
  });
});

test('chapters endpoint exposes the compaction hierarchy', async () => {
  await withServer(async (base) => {
    const { status, body } = await get(base, '/api/chapters');
    assert.equal(status, 200);
    const b = body as { chapters: unknown[]; scenes: unknown[] };
    assert.ok(Array.isArray(b.chapters));
    assert.ok((b.scenes as unknown[]).length > 0);
  });
});

test('timeline endpoint assembles scenes, chapters and divergences into one spine', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    world.chronicle.upsertScene(1, { chapter: 1, title: 'The morning' });
    world.chronicle.upsertChapter(1, { title: 'Opening' });

    const { status, body } = await get(base, '/api/timeline');
    assert.equal(status, 200);
    const b = body as {
      currentScene: number;
      chapters: Array<{ chapter: number; title: string }>;
      scenes: Array<{ scene: number; title: string; turnCount: number; divergences: unknown[] }>;
      divergenceCount: number;
    };
    assert.equal(b.currentScene, 1);
    assert.ok(b.chapters.some((c) => c.chapter === 1 && c.title === 'Opening'));
    const scene1 = b.scenes.find((s) => s.scene === 1);
    assert.ok(scene1, 'scene 1 is present even though it has both a row and turns');
    assert.equal(scene1!.title, 'The morning');
    assert.equal(scene1!.turnCount, 1, 'the turn played above is counted');
    assert.ok(b.divergenceCount >= 0);
  });
});

test('timeline endpoint marks the exact scenes divergences happened at', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    world.session.set({ scene: 2, turn: 0 });
    world.chronicle.addDivergence(2, 'override', 'the player overrode a vow refusal', 'the vow would have held');

    const { body } = await get(base, '/api/timeline');
    const b = body as { scenes: Array<{ scene: number; divergences: Array<{ kind: string; detail: string }> }> };
    const scene2 = b.scenes.find((s) => s.scene === 2);
    assert.ok(scene2, 'scene 2 exists even with no turns yet, since it is the current scene');
    assert.equal(scene2!.divergences.length, 1);
    assert.equal(scene2!.divergences[0]!.kind, 'override');
    const scene1 = b.scenes.find((s) => s.scene === 1);
    assert.equal(scene1!.divergences.length, 0, 'the divergence is attributed only to the scene it happened at');
  });
});

test('timeline endpoint on an empty book still returns 200 with the current scene present', async () => {
  await withServer(async (base) => {
    const { status, body } = await get(base, '/api/timeline');
    assert.equal(status, 200);
    const b = body as { currentScene: number; scenes: Array<{ scene: number }> };
    assert.equal(b.currentScene, 1);
    assert.ok(b.scenes.some((s) => s.scene === 1), 'scene 1 exists from the moment a story does');
  });
});

test('scene close advances the scene and summarises what closed, the UI equivalent of /scene', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    await send(base, 'POST', '/api/play', { input: 'i check the door' });
    assert.equal(world.session.get().scene, 1);

    const { status, body } = await send(base, 'POST', '/api/scene/close');
    assert.equal(status, 200);
    const b = body as { closedScene: number; nowScene: number; summary: string | null; scenesSummarised: number[] };
    assert.equal(b.closedScene, 1);
    assert.equal(b.nowScene, 2);
    assert.deepEqual(b.scenesSummarised, [1]);
    assert.ok(b.summary && /char:/.test(b.summary));
    assert.equal(world.session.get().scene, 2);
    assert.equal(world.session.get().turn, 0);
  });
});

test('state endpoint accumulates provider usage across turns', async () => {
  await withServer(async (base) => {
    const before = await get(base, '/api/state');
    assert.equal((before.body as { usage: { calls: number } }).usage.calls, 0);

    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    await send(base, 'POST', '/api/play', { input: 'i check the door' });

    const { body } = await get(base, '/api/state');
    const usage = (body as { usage: { tokensIn: number; tokensOut: number; calls: number; byRole: Record<string, unknown> } }).usage;
    assert.ok(usage.calls > 0, 'two turns make more than zero provider calls');
    assert.ok(usage.tokensIn > 0);
    assert.ok(usage.tokensOut > 0);
    assert.ok(Object.keys(usage.byRole).length > 0);
  });
});

test('an unknown api route is a clear 404', async () => {
  await withServer(async (base) => {
    const { status, body } = await get(base, '/api/nope');
    assert.equal(status, 404);
    assert.match((body as { error: string }).error, /no route/);
  });
});

test('malformed and oversized JSON bodies are rejected at the HTTP boundary', async () => {
  await withServer(async (base) => {
    const malformed = await fetch(`${base}/api/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(malformed.status, 400);
    assert.match(((await malformed.json()) as { error: string }).error, /valid JSON/);

    const wrongType = await fetch(`${base}/api/threads`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    assert.equal(wrongType.status, 415);

    const oversized = await fetch(`${base}/api/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x'.repeat(1024 * 1024) }),
    });
    assert.equal(oversized.status, 413);
  });
});

test('a path traversal attempt cannot escape the web root', async () => {
  const world = World.open(':memory:');
  seedWorld(world);
  const engine = new Engine({ world, providers: new ProviderRegistry(new MockProvider()) });
  const server = createApiServer({ world, engine, webRoot: 'web/dist' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/../../package.json`);
  const text = await res.text();
  assert.ok(!text.includes('"name": "fabulist"'), 'must not serve files outside the root');
  await new Promise<void>((r) => server.close(() => r()));
  world.close();
});

// ------------------------------------------------------------------ stories

test('GET /api/stories lists every story in the file, most recently played first', async () => {
  await withServer(async (base, world) => {
    const { status, body } = await get(base, '/api/stories');
    assert.equal(status, 200);
    const list = body as Array<{ id: string }>;
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, world.storyId);
  });
});

test('POST /api/stories creates a fresh story sharing canon, without switching to it', async () => {
  await withServer(async (base, world) => {
    const { status, body } = await send(base, 'POST', '/api/stories', { title: 'A second playthrough' });
    assert.equal(status, 201);
    const created = body as { id: string; title: string; forkedFrom: string | null };
    assert.equal(created.title, 'A second playthrough');
    assert.equal(created.forkedFrom, null);

    const list = (await get(base, '/api/stories')).body as Array<{ id: string }>;
    assert.equal(list.length, 2);

    // The server is still looking at the original story: creating another
    // one does not implicitly switch to it.
    const state = (await get(base, '/api/state')).body as { session: { scene: number } };
    assert.equal(state.session.scene, world.session.get().scene);
  });
});

test('POST /api/stories/fork with no atScene forks the current story fresh; with atScene, continues it', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });

    const fresh = await send(base, 'POST', '/api/stories/fork', { title: 'fresh fork' });
    assert.equal(fresh.status, 201);
    const freshBody = fresh.body as { story: { id: string }; copiedFrom: string | null };
    assert.equal(freshBody.copiedFrom, null);
    assert.equal(world.withStory(freshBody.story.id).chronicle.turns().length, 0);

    const continued = await send(base, 'POST', '/api/stories/fork', { title: 'continued', atScene: 1 });
    assert.equal(continued.status, 201);
    const continuedBody = continued.body as { story: { id: string }; copiedFrom: string; copiedUpToScene: number };
    assert.equal(continuedBody.copiedFrom, world.storyId);
    assert.equal(continuedBody.copiedUpToScene, 1);

    // The original story is unaffected by either fork.
    assert.equal(world.chronicle.turns().length, 1);
  });
});

test('POST /api/stories/fork can branch a story other than the one currently open, via an explicit fromStoryId', async () => {
  await withMultiStoryServer(async (base, world, currentStory) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    const originalStoryId = world.storyId;

    const created = (await send(base, 'POST', '/api/stories', { title: 'other' })).body as { id: string };
    // Switch away, so `originalStoryId` is no longer the server's current story.
    await send(base, 'POST', `/api/stories/${encodeURIComponent(created.id)}/switch`, {});
    assert.equal(currentStory.id(), created.id, 'current story really did move');

    const forked = await send(base, 'POST', '/api/stories/fork', {
      fromStoryId: originalStoryId,
      atScene: 2,
      title: 'branched without switching back',
    });
    assert.equal(forked.status, 201);
    const forkedBody = forked.body as { story: { id: string }; copiedFrom: string };
    assert.equal(forkedBody.copiedFrom, originalStoryId);

    // The server's current story never moved during the fork — still `created`.
    assert.equal(currentStory.id(), created.id, 'forking a non-current story does not switch to it');
    assert.equal(world.withStory(forkedBody.story.id).chronicle.turns().length, 1, "the fork copied the original story's turn");
  });
});

// ------------------------------------------------------------------ rollback

test('POST /api/rollback defaults to fork mode: switches to a new sibling, leaves the original untouched', async () => {
  await withMultiStoryServer(async (base, world, currentStory) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    world.session.set({ scene: 2, turn: 0 });
    await send(base, 'POST', '/api/play', { input: 'i check the door' });
    const originalStoryId = world.storyId;
    const beforeTurns = world.chronicle.turns().length;

    const { status, body } = await send(base, 'POST', '/api/rollback', { scene: 2 });
    assert.equal(status, 200);
    const result = body as { mode: string; toScene: number; forkedStory: { id: string } };
    assert.equal(result.mode, 'fork');
    assert.equal(result.toScene, 2);
    assert.ok(result.forkedStory.id, 'the stable safe-fork response identifies the selected sibling');

    // The route switched the server-wide pointer (login-off) to the fork.
    assert.equal(currentStory.id(), result.forkedStory.id);
    assert.notEqual(currentStory.id(), originalStoryId);

    // The original story: completely untouched.
    assert.equal(world.withStory(originalStoryId).chronicle.turns().length, beforeTurns);
  });
});

test('POST /api/rollback in destructive mode truncates the current story in place', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    world.session.set({ scene: 2, turn: 0 });
    await send(base, 'POST', '/api/play', { input: 'i check the door' });

    const { status, body } = await send(base, 'POST', '/api/rollback', { scene: 2, mode: 'destructive' });
    assert.equal(status, 200);
    const result = body as { mode: string; toScene: number; removed: { turns: number } };
    assert.equal(result.mode, 'destructive');
    assert.ok(result.removed.turns >= 1);
    assert.equal(world.session.get().scene, 2);
    assert.equal(world.chronicle.turns().length, 1, 'only the scene-1 turn survives');
  });
});

test('POST /api/rollback in destructive mode needs no CurrentStory at all', async () => {
  await withServer(async (base) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    const { status } = await send(base, 'POST', '/api/rollback', { scene: 1, mode: 'destructive' });
    assert.equal(status, 200, 'destructive mode never needs to switch anything, so no CurrentStory is required');
  });
});

test('POST /api/rollback retains an exact turn and defaults to an isolated fork', async () => {
  await withMultiStoryServer(async (base, world, currentStory) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    await send(base, 'POST', '/api/play', { input: 'i check the door' });
    await send(base, 'POST', '/api/play', { input: 'i hide the psalter' });
    const sourceId = world.storyId;
    const target = world.chronicle.turns()[1]!;

    const { status, body } = await send(base, 'POST', '/api/rollback', { turnId: target.id });
    assert.equal(status, 200);
    const result = body as { mode: string; toTurnId: string; forkedStory: { id: string } };
    assert.equal(result.mode, 'fork');
    assert.equal(result.toTurnId, target.id);
    assert.equal(world.withStory(sourceId).chronicle.turns().length, 3, 'the source remains intact');
    assert.equal(world.withStory(result.forkedStory.id).chronicle.turns().length, 2, 'the selected turn is retained');
    assert.equal(currentStory.id(), result.forkedStory.id, 'the default fork becomes current');
  });
});

test('POST /api/scene/split validates exact targets and returns derived layout metadata', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    await send(base, 'POST', '/api/play', { input: 'i check the door' });
    await send(base, 'POST', '/api/play', { input: 'i hide the psalter' });
    const target = world.chronicle.turns()[1]!;

    const split = await send(base, 'POST', '/api/scene/split', { turnId: target.id });
    assert.equal(split.status, 200);
    const splitBody = split.body as {
      turnId: string; startsAtTurnId: string; scene: number; chapter: number; startsScene: boolean; target?: never;
    };
    assert.equal(splitBody.turnId, target.id);
    assert.equal(splitBody.startsAtTurnId, target.id);
    assert.equal(splitBody.scene, 2);
    assert.equal(splitBody.chapter, 1);
    assert.equal(splitBody.startsScene, true);
    assert.equal(splitBody.target, undefined, 'the public response contract does not expose internal transaction metadata');

    const duplicate = await send(base, 'POST', '/api/scene/split', { turnId: target.id });
    assert.equal(duplicate.status, 400);
    assert.match((duplicate.body as { error: string }).error, /already starts a scene/);
    const unknown = await send(base, 'POST', '/api/scene/split', { turnId: 'turn:unknown' });
    assert.equal(unknown.status, 400);
    assert.equal((await send(base, 'POST', '/api/scene/split', { turnId: '' })).status, 400, 'malformed targets remain validation errors');
    const missing = world.chronicle.turns()[2]!;
    world.db.prepare(`DELETE FROM history_checkpoints WHERE story_id = ? AND turn_id = ?`).run(world.storyId, missing.id);
    const ineligible = await send(base, 'POST', '/api/scene/split', { turnId: missing.id });
    assert.equal(ineligible.status, 400);
    assert.match((ineligible.body as { error: string }).error, /checkpoint/);
    const legacy = world.chronicle.addTurn({
      scene: 2,
      turn: 99,
      rawInput: 'legacy turn',
      intent: null,
      delta: null,
      bookProse: 'Legacy prose.',
      pinned: false,
      meta: { integrity: null, referee: null, move: null, frameLog: null, lint: null, providerCalls: [] },
    });
    const legacyTarget = await send(base, 'POST', '/api/scene/split', { turnId: legacy.id });
    assert.equal(legacyTarget.status, 400);
    assert.match((legacyTarget.body as { error: string }).error, /legacy/);
    const legacyRollback = await send(base, 'POST', '/api/rollback', { turnId: legacy.id, mode: 'destructive' });
    assert.equal(legacyRollback.status, 400);
    assert.match((legacyRollback.body as { error: string }).error, /legacy/);
    const unknownRollback = await send(base, 'POST', '/api/rollback', { turnId: 'turn:unknown', mode: 'destructive' });
    assert.equal(unknownRollback.status, 400);
    const ineligibleRollback = await send(base, 'POST', '/api/rollback', { turnId: missing.id, mode: 'destructive' });
    assert.equal(ineligibleRollback.status, 400);
    assert.match((ineligibleRollback.body as { error: string }).error, /checkpoint/);
  });
});

test('POST /api/rollback surfaces unexpected checkpoint restore errors as 500', async () => {
  await withServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    const target = world.chronicle.turns()[0]!;
    const originalRestoreTurn = HistoryStore.prototype.restoreTurn;
    HistoryStore.prototype.restoreTurn = () => {
      throw new Error('rollback persistence failed');
    };
    try {
      const failed = await send(base, 'POST', '/api/rollback', { turnId: target.id, mode: 'destructive' });
      assert.equal(failed.status, 500);
      assert.match((failed.body as { error: string }).error, /rollback persistence failed/);
    } finally {
      HistoryStore.prototype.restoreTurn = originalRestoreTurn;
    }
  });
});

test('POST /api/scene/split surfaces unexpected persistence errors as 500', async () => {
  await withServer(async (base) => {
    const originalSplitBefore = HistoryStore.prototype.splitBefore;
    HistoryStore.prototype.splitBefore = () => {
      throw new Error('split persistence failed');
    };
    try {
      const failed = await send(base, 'POST', '/api/scene/split', { turnId: 'turn:any' });
      assert.equal(failed.status, 500);
      assert.match((failed.body as { error: string }).error, /split persistence failed/);
    } finally {
      HistoryStore.prototype.splitBefore = originalSplitBefore;
    }
  });
});

test('POST /api/rollback in fork mode 503s without a CurrentStory to switch through', async () => {
  await withServer(async (base) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    const { status, body } = await send(base, 'POST', '/api/rollback', { scene: 1 });
    assert.equal(status, 503);
    assert.match((body as { error: string }).error, /story management/);
  });
});

test('POST /api/rollback refuses ambiguous or out-of-range input with a clear 400', async () => {
  await withServer(async (base) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    const neither = await send(base, 'POST', '/api/rollback', { mode: 'destructive' });
    assert.equal(neither.status, 400);
    assert.match((neither.body as { error: string }).error, /exactly one/);
    const multiple = await send(base, 'POST', '/api/rollback', { scene: 1, turnId: 'turn:2', mode: 'destructive' });
    assert.equal(multiple.status, 400);
    assert.equal(
      (await send(base, 'POST', '/api/rollback', { turnId: '', mode: 'destructive' })).status,
      400,
      'malformed targets remain validation errors',
    );

    const tooFar = await send(base, 'POST', '/api/rollback', { scene: 99, mode: 'destructive' });
    assert.equal(tooFar.status, 400);
    assert.match((tooFar.body as { error: string }).error, /has not happened yet/);
  });
});

test('POST /api/rollback with login on never moves the shared server-wide pointer, only worldFor resolution', async () => {
  await withLoginServer(
    { 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } },
    async (base, world, currentStory) => {
      const aliceHeaders = { ...cookieHeader('alice-cookie'), 'content-type': 'application/json' };
      await fetch(`${base}/api/play`, { method: 'POST', headers: aliceHeaders, body: JSON.stringify({ input: 'i warm the ink' }) });
      const pointerBefore = currentStory.id();

      const res = await fetch(`${base}/api/rollback`, { method: 'POST', headers: aliceHeaders, body: JSON.stringify({ scene: 1 }) });
      assert.equal(res.status, 200);
      const result = (await res.json()) as { mode: string; forkedStory: { id: string } };
      assert.equal(result.mode, 'fork');

      // The shared pointer this login-off `withServer`/`withMultiStoryServer`
      // test above relies on must NOT have moved — a signed-in caller's own
      // rollback must never drag every other user onto their fork.
      assert.equal(currentStory.id(), pointerBefore, "alice's rollback did not touch the server-wide pointer");

      // But alice's own next request resolves to the fork anyway, via
      // worldFor's "most recently played of my own stories" — the fork's
      // createStory call stamps last_played_at as now.
      const state = await fetch(`${base}/api/state`, { headers: aliceHeaders });
      const stateBody = (await state.json()) as { session: { scene: number } };
      assert.equal(stateBody.session.scene, 1, "alice's next request lands on the fresh fork, not her old story");
      void world;
    },
  );
});

test('story management routes 503 when the server has no CurrentStory configured', async () => {
  await withServer(async (base) => {
    const { status, body } = await send(base, 'POST', '/api/stories/some-id/switch', {});
    assert.equal(status, 503);
    assert.match((body as { error: string }).error, /not enabled/);
  });
});

test('switching stories takes effect on the very next request, no restart', async () => {
  await withMultiStoryServer(async (base, world) => {
    await send(base, 'POST', '/api/play', { input: 'i warm the ink' });
    assert.equal(world.chronicle.turns().length, 1);

    const created = (await send(base, 'POST', '/api/stories', { title: 'second' })).body as { id: string };

    const switched = await send(base, 'POST', `/api/stories/${encodeURIComponent(created.id)}/switch`, {});
    assert.equal(switched.status, 200);
    assert.equal((switched.body as { current: string }).current, created.id);

    // The server now resolves the second story on every route, immediately.
    const state = (await get(base, '/api/state')).body as { session: { scene: number } };
    assert.equal(state.session.scene, 1, 'the fresh story starts at scene 1');

    await send(base, 'POST', '/api/play', { input: 'i check the door' });
    assert.equal(world.withStory(created.id).chronicle.turns().length, 1, 'the turn landed on the switched-to story');
    assert.equal(world.chronicle.turns().length, 1, 'the original story is untouched by anything played after the switch');
  });
});

test('switching to a story that does not exist is refused with a 404, not a silent no-op', async () => {
  await withMultiStoryServer(async (base) => {
    const { status, body } = await send(base, 'POST', '/api/stories/story%3Adoes-not-exist/switch', {});
    assert.equal(status, 404);
    assert.match((body as { error: string }).error, /no story/);
  });
});

test('PUT /api/stories/:id/title renames a story without switching to it', async () => {
  await withServer(async (base, world) => {
    const created = (await send(base, 'POST', '/api/stories', { title: 'old name' })).body as { id: string };
    const { status } = await send(base, 'PUT', `/api/stories/${encodeURIComponent(created.id)}/title`, { title: 'new name' });
    assert.equal(status, 200);
    const list = (await get(base, '/api/stories')).body as Array<{ id: string; title: string }>;
    assert.equal(list.find((s) => s.id === created.id)?.title, 'new name');
    // The current story's own title is untouched.
    assert.equal(list.find((s) => s.id === world.storyId)?.title, world.session.info().title);
  });
});

test('DELETE /api/stories/:id removes a story and everything scoped to it, but refuses the currently open one', async () => {
  await withServer(async (base, world) => {
    const created = (await send(base, 'POST', '/api/stories', { title: 'to delete' })).body as { id: string };

    const selfDelete = await send(base, 'DELETE', `/api/stories/${encodeURIComponent(world.storyId)}`);
    assert.equal(selfDelete.status, 409, 'refuses to delete the story currently open');

    const del = await send(base, 'DELETE', `/api/stories/${encodeURIComponent(created.id)}`);
    assert.equal(del.status, 200);
    const list = (await get(base, '/api/stories')).body as Array<{ id: string }>;
    assert.ok(!list.some((s) => s.id === created.id));
  });
});

test('DELETE /api/stories/:id refuses to delete the last story in a world', async () => {
  await withServer(async (base, world) => {
    const created = (await send(base, 'POST', '/api/stories', { title: 'second' })).body as { id: string };
    // Remove the original directly at the store level, so `created` becomes
    // the sole remaining story — the route itself refuses to delete
    // whichever story `world` (the server's fixed, non-switching handle in
    // this test) currently points at, so this is the only way to reach
    // "exactly one story left" without a CurrentStory-backed server.
    const { deleteStory } = await import('../src/store/world.ts');
    deleteStory(world.db, world.storyId);

    const del = await send(base, 'DELETE', `/api/stories/${encodeURIComponent(created.id)}`);
    assert.equal(del.status, 400);
    assert.match((del.body as { error: string }).error, /last story/);
  });
});

// ------------------------------------------------------ per-user stories

/**
 * A minimal fake shaped exactly like the one seam the WorkOS provider
 * (`src/auth/workos-provider.ts`) calls through — `workos.userManagement
 * .loadSealedSession(...).authenticate()` — mapping a request's raw
 * session-cookie *value* directly to a `SessionUser`, keyed by a plain
 * lookup table rather than any real cryptography. This tests the ownership
 * branching these routes now do, not WorkOS's own cookie-sealing (already
 * verified against a real account and a real browser login in the session
 * that added `src/auth/`) — a real `sealData`/`unsealData` round trip would
 * only re-prove code this codebase doesn't own and already trusts.
 */
function fakeAuthConfig(
  usersByCookie: Record<string, { id: string; email: string; emailVerified?: boolean }>,
  adminEmails: string[] = [],
): AuthConfig {
  return {
    requireLogin: true,
    adminEmails: new Set(adminEmails.map((e) => e.toLowerCase())),
    callbackOrigin: 'http://127.0.0.1:4317',
    provider: createWorkosProvider({
      clientId: 'client_test',
      cookiePassword: 'x'.repeat(32),
      workos: {
        userManagement: {
          loadSealedSession: ({ sessionData }: { sessionData: string }) => ({
            authenticate: async () => {
              const found = usersByCookie[sessionData];
              if (!found) return { authenticated: false as const, reason: 'invalid_session_cookie' as const };
              return { authenticated: true as const, user: { emailVerified: true, ...found, firstName: null, lastName: null } };
            },
          }),
        },
      } as unknown as WorkOS,
    }),
  };
}

function cookieHeader(value: string): Record<string, string> {
  return { cookie: `${SESSION_COOKIE}=${encodeURIComponent(value)}` };
}

async function withLoginServer(
  usersByCookie: Record<string, { id: string; email: string; emailVerified?: boolean }>,
  fn: (base: string, world: World, currentStory: CurrentStory) => Promise<void>,
  adminEmails: string[] = [],
) {
  const world = World.open(':memory:');
  seedWorld(world);
  const currentStory = new CurrentStory(world.db, world.storyId);
  const engine = new Engine({ world: () => currentStory.world(), providers: new ProviderRegistry(new MockProvider()) });
  const authConfig = fakeAuthConfig(usersByCookie, adminEmails);
  const server = createApiServer({ world: () => currentStory.world(), engine, currentStory, authConfig });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, world, currentStory);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    world.close();
  }
}

async function withLoginImageServer(
  usersByCookie: Record<string, { id: string; email: string }>,
  fn: (base: string) => Promise<void>,
  adminEmails: string[] = [],
) {
  const world = World.open(':memory:');
  seedWorld(world);
  const currentStory = new CurrentStory(world.db, world.storyId);
  const engine = new Engine({ world: () => currentStory.world(), providers: new ProviderRegistry(new MockProvider()) });
  const authConfig = fakeAuthConfig(usersByCookie, adminEmails);
  const imageRegistry = new SwappableImageRegistry(new MockImageProvider(), 'mock');
  const server = createApiServer({ world: () => currentStory.world(), engine, currentStory, authConfig, imageRegistry });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    world.close();
  }
}

test('GET /api/stories with login on returns only the calling user\u2019s own stories, never another\u2019s', async () => {
  await withLoginServer(
    { 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' }, 'bob-cookie': { id: 'user_bob', email: 'bob@x.com' } },
    async (base) => {
      // Each user's first request auto-creates their own story (worldFor -> resolveOrCreateStoryForUser).
      const aliceHeaders = cookieHeader('alice-cookie');
      const bobHeaders = cookieHeader('bob-cookie');
      await fetch(`${base}/api/state`, { headers: aliceHeaders }); // touches/creates alice's story
      await fetch(`${base}/api/state`, { headers: bobHeaders }); // touches/creates bob's story

      const aliceList = await fetch(`${base}/api/stories`, { headers: aliceHeaders });
      const aliceStories = (await aliceList.json()) as Array<{ ownerUserId: string | null }>;
      assert.equal(aliceStories.length, 1);
      assert.equal(aliceStories[0]?.ownerUserId, 'user_alice');

      const bobList = await fetch(`${base}/api/stories`, { headers: bobHeaders });
      const bobStories = (await bobList.json()) as Array<{ ownerUserId: string | null }>;
      assert.equal(bobStories.length, 1);
      assert.equal(bobStories[0]?.ownerUserId, 'user_bob');
    },
  );
});

test('a request with no session gets 401 on an API route when login is required', async () => {
  await withLoginServer({ 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } }, async (base) => {
    const res = await fetch(`${base}/api/stories`);
    assert.equal(res.status, 401);
  });
});

test('POST /api/stories with login on attributes the new story to the calling user', async () => {
  await withLoginServer({ 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } }, async (base) => {
    const res = await fetch(`${base}/api/stories`, {
      method: 'POST',
      headers: { ...cookieHeader('alice-cookie'), 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'alice\u2019s new story' }),
    });
    const body = (await res.json()) as { ownerUserId: string | null };
    assert.equal(body.ownerUserId, 'user_alice');
  });
});

test('renaming, deleting, or switching to another user\u2019s story is refused with 403', async () => {
  await withLoginServer(
    { 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' }, 'bob-cookie': { id: 'user_bob', email: 'bob@x.com' } },
    async (base) => {
      const aliceHeaders = { ...cookieHeader('alice-cookie'), 'content-type': 'application/json' };
      const bobHeaders = { ...cookieHeader('bob-cookie'), 'content-type': 'application/json' };
      const bobHeadersNoContentType = cookieHeader('bob-cookie');

      const created = await fetch(`${base}/api/stories`, { method: 'POST', headers: aliceHeaders, body: JSON.stringify({ title: 'alice only' }) });
      const alicesStory = (await created.json()) as { id: string };

      const renameAttempt = await fetch(`${base}/api/stories/${encodeURIComponent(alicesStory.id)}/title`, {
        method: 'PUT',
        headers: bobHeaders,
        body: JSON.stringify({ title: 'hijacked' }),
      });
      assert.equal(renameAttempt.status, 403);

      const deleteAttempt = await fetch(`${base}/api/stories/${encodeURIComponent(alicesStory.id)}`, {
        method: 'DELETE',
        headers: bobHeadersNoContentType,
      });
      assert.equal(deleteAttempt.status, 403);

      const switchAttempt = await fetch(`${base}/api/stories/${encodeURIComponent(alicesStory.id)}/switch`, {
        method: 'POST',
        headers: bobHeadersNoContentType,
      });
      assert.equal(switchAttempt.status, 403);

      // Alice herself, meanwhile, may do all three.
      const aliceRename = await fetch(`${base}/api/stories/${encodeURIComponent(alicesStory.id)}/title`, {
        method: 'PUT',
        headers: aliceHeaders,
        body: JSON.stringify({ title: 'still alice\u2019s' }),
      });
      assert.equal(aliceRename.status, 200);
    },
  );
});

test('forking another user\u2019s story is refused with 403, forking one\u2019s own succeeds and is owned by the forker', async () => {
  await withLoginServer(
    { 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' }, 'bob-cookie': { id: 'user_bob', email: 'bob@x.com' } },
    async (base) => {
      const aliceHeaders = { ...cookieHeader('alice-cookie'), 'content-type': 'application/json' };
      const bobHeaders = { ...cookieHeader('bob-cookie'), 'content-type': 'application/json' };

      const created = await fetch(`${base}/api/stories`, { method: 'POST', headers: aliceHeaders, body: JSON.stringify({ title: 'alice source' }) });
      const alicesStory = (await created.json()) as { id: string };

      const bobForkAttempt = await fetch(`${base}/api/stories/fork`, {
        method: 'POST',
        headers: bobHeaders,
        body: JSON.stringify({ fromStoryId: alicesStory.id }),
      });
      assert.equal(bobForkAttempt.status, 403);

      const aliceForkOwn = await fetch(`${base}/api/stories/fork`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ fromStoryId: alicesStory.id, title: 'alice\u2019s fork' }),
      });
      assert.equal(aliceForkOwn.status, 201);
      const forkBody = (await aliceForkOwn.json()) as { story: { ownerUserId: string | null } };
      assert.equal(forkBody.story.ownerUserId, 'user_alice');
    },
  );
});

test('an unowned story (created before login existed) is invisible to a logged-in user\u2019s list, but ownsStoryOrRespond still allows acting on it', async () => {
  await withLoginServer({ 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } }, async (base, world) => {
    const { createStory } = await import('../src/store/world.ts');
    const unowned = createStory(world.db, { title: 'pre-login save' }); // no ownerUserId

    const list = await fetch(`${base}/api/stories`, { headers: cookieHeader('alice-cookie') });
    const stories = (await list.json()) as Array<{ id: string }>;
    assert.ok(!stories.some((s) => s.id === unowned.id), 'an unowned story never appears in a logged-in user\u2019s own list');

    // Not exclusively anyone's, so not yet a 403 either — see ownsStoryOrRespond's own doc comment.
    const rename = await fetch(`${base}/api/stories/${encodeURIComponent(unowned.id)}/title`, {
      method: 'PUT',
      headers: { ...cookieHeader('alice-cookie'), 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'renamed' }),
    });
    assert.equal(rename.status, 200);
  });
});

/**
 * The actual claim this whole feature makes, proven directly: two logged-in
 * users each play a turn through the real turn-taking route — not the
 * story-management routes above — and end up with completely separate
 * chronicles, on separate auto-created stories, sharing only canon. This is
 * what `engine.takeTurn`'s `world` override (`TakeTurnOptions.world`,
 * wired in `/api/play`) actually exists for: without it, both of these
 * calls would have landed on whichever story `CurrentStory`'s legacy shared
 * pointer happened to resolve to, and alice's turn could have been written
 * into bob's story or vice versa depending on request order.
 */
test('two logged-in users playing a turn each land on their own separate story, never each other\u2019s', async () => {
  await withLoginServer(
    { 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' }, 'bob-cookie': { id: 'user_bob', email: 'bob@x.com' } },
    async (base, world) => {
      const aliceHeaders = { ...cookieHeader('alice-cookie'), 'content-type': 'application/json' };
      const bobHeaders = { ...cookieHeader('bob-cookie'), 'content-type': 'application/json' };

      const aliceTurn = await fetch(`${base}/api/play`, { method: 'POST', headers: aliceHeaders, body: JSON.stringify({ input: 'i warm the ink and keep copying' }) });
      assert.equal(aliceTurn.status, 200);
      const bobTurn = await fetch(`${base}/api/play`, { method: 'POST', headers: bobHeaders, body: JSON.stringify({ input: 'i wait for the captain' }) });
      assert.equal(bobTurn.status, 200);

      const aliceStories = (await (await fetch(`${base}/api/stories`, { headers: cookieHeader('alice-cookie') })).json()) as Array<{ id: string }>;
      const bobStories = (await (await fetch(`${base}/api/stories`, { headers: cookieHeader('bob-cookie') })).json()) as Array<{ id: string }>;
      assert.equal(aliceStories.length, 1);
      assert.equal(bobStories.length, 1);
      assert.notEqual(aliceStories[0]?.id, bobStories[0]?.id, 'each landed on their own auto-created story');

      // Read the chronicle directly, at the store level, for both stories —
      // the one place that can prove no cross-contamination happened, since
      // the API's own per-request resolution is exactly the mechanism under test.
      const aliceWorld = world.withStory(aliceStories[0]!.id);
      const bobWorld = world.withStory(bobStories[0]!.id);
      assert.equal(aliceWorld.chronicle.turns().length, 1);
      assert.equal(bobWorld.chronicle.turns().length, 1);
      assert.equal(aliceWorld.chronicle.turns()[0]?.rawInput, 'i warm the ink and keep copying');
      assert.equal(bobWorld.chronicle.turns()[0]?.rawInput, 'i wait for the captain');
    },
  );
});

// -------------------------------------------------- admin-only system settings

/**
 * Every route that touches server-wide state — which LLM/image provider is
 * configured, which profile is active, canon ingest for an existing world —
 * rather than anything scoped to the caller's own story. Style, knobs, and
 * palette are deliberately absent from this list: they live on `stories`
 * (`style`/`knobs` columns) or `style_anchors` (`story_id`-scoped), so they
 * are already per-story, hence already per-user once login is on — nothing
 * about them needed gating. This list exists so the coverage below can
 * assert "these specific routes, and only these" rather than drifting
 * silently if a future route is added to one of these panels and the author
 * forgets `requireAdmin`.
 *
 * `:key`/`:id` placeholders are filled with `x` — none of these need to
 * resolve to a real provider/job for the *admin check itself* to fire,
 * since `requireAdmin` runs before any of that lookup in every route it
 * guards.
 */
const ADMIN_ONLY_ROUTES: Array<[method: string, path: string, body?: unknown]> = [
  ['GET', '/api/images/providers'],
  ['POST', '/api/images/profile', {}],
  ['GET', '/api/providers'],
  ['POST', '/api/providers/profile', { profile: 'mock' }],
  ['GET', '/api/config'],
  ['PUT', '/api/config', {}],
  ['PUT', '/api/config/provider/x', {}],
  ['DELETE', '/api/config/provider/x'],
  ['POST', '/api/config/provider/test', {}],
  ['PUT', '/api/config/image-provider/x', {}],
  ['DELETE', '/api/config/image-provider/x'],
  ['POST', '/api/config/image-provider/test', {}],
  ['POST', '/api/config/blocklist', { phrase: 'x' }],
  ['GET', '/api/setup/ingest-health'],
  ['POST', '/api/setup/continue', {}],
];

test('every system-settings route 403s a signed-in non-admin', async () => {
  await withLoginServer({ 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } }, async (base) => {
    for (const [method, path, body] of ADMIN_ONLY_ROUTES) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...cookieHeader('alice-cookie'), 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(res.status, 403, `${method} ${path} should 403 a non-admin, got ${res.status}`);
    }
  });
});

test('image provider readiness is visible to a signed-in non-admin without exposing provider probes', async () => {
  await withLoginImageServer({ 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } }, async (base) => {
    const status = await fetch(`${base}/api/images/status`, { headers: cookieHeader('alice-cookie') });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { profile: 'mock', ready: true });

    const providers = await fetch(`${base}/api/images/providers`, { headers: cookieHeader('alice-cookie') });
    assert.equal(providers.status, 403);
  });
});

test('every system-settings route lets an admin past the gate (to whatever the route does next, never a 403)', async () => {
  await withLoginServer(
    { 'admin-cookie': { id: 'user_admin', email: 'admin@x.com' } },
    async (base) => {
      for (const [method, path, body] of ADMIN_ONLY_ROUTES) {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { ...cookieHeader('admin-cookie'), 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        assert.notEqual(res.status, 403, `${method} ${path} should not 403 an admin, got ${res.status}`);
      }
    },
    ['admin@x.com'],
  );
});

test('the admin allowlist matches case-insensitively', async () => {
  await withLoginServer(
    { 'admin-cookie': { id: 'user_admin', email: 'Admin@X.com' } },
    async (base) => {
      const res = await fetch(`${base}/api/providers`, { headers: cookieHeader('admin-cookie') });
      assert.notEqual(res.status, 403, 'the allowlist entry "admin@x.com" must still match "Admin@X.com"');
    },
    ['admin@x.com'],
  );
});

test('an admin-listed email the identity provider has not verified is an ordinary user', async () => {
  await withLoginServer(
    { 'squatter-cookie': { id: 'user_squatter', email: 'admin@x.com', emailVerified: false } },
    async (base) => {
      const res = await fetch(`${base}/api/providers`, { headers: cookieHeader('squatter-cookie') });
      assert.equal(res.status, 403, 'signing up with the admin’s address must not be enough');
    },
    ['admin@x.com'],
  );
});

test('a request with no session at all still 401s on a system-settings route, distinct from the 403 a signed-in non-admin gets', async () => {
  await withLoginServer({ 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } }, async (base) => {
    const res = await fetch(`${base}/api/providers`);
    assert.equal(res.status, 401);
  });
});

test('with login off, system-settings routes are unrestricted \u2014 no admin allowlist needed for a local, single-user server', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/providers`);
    assert.notEqual(res.status, 403);
    assert.notEqual(res.status, 401);
  });
});

test('knobs and style, unlike system settings, are never admin-gated \u2014 they are already per-story, hence per-user', async () => {
  await withLoginServer({ 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } }, async (base) => {
    const knobs = await fetch(`${base}/api/knobs`, { headers: cookieHeader('alice-cookie') });
    assert.equal(knobs.status, 200);
    const style = await fetch(`${base}/api/style`, { headers: cookieHeader('alice-cookie') });
    assert.equal(style.status, 200);
  });
});


/**
 * `/api/meta` exists so a stale server is diagnosable. The web client is a
 * static bundle, so rebuilding `dist/` while an old server keeps running
 * produces a UI whose newer controls 404 — which is how
 * `no route for POST /api/stories` was first seen, from a Stories tab that
 * rendered perfectly.
 */
test('the meta endpoint reports the route inventory this build serves', async () => {
  await withServer(async (base) => {
    const { status, body } = await get(base, '/api/meta');
    assert.equal(status, 200);
    const routes = body.routes as string[];

    assert.ok(routes.length > 40, `expected a real inventory, got ${routes.length}`);
    assert.ok(routes.includes('GET /api/meta'), 'it reports itself');
    // The routes whose absence produced the original confusing 404.
    for (const r of ['GET /api/stories', 'POST /api/stories', 'DELETE /api/stories/:id']) {
      assert.ok(routes.includes(r), `${r} missing from the inventory`);
    }
    // Parameterised paths are reported in their literal `:param` form, not as a
    // compiled regex, so a client can compare them by string equality.
    assert.ok(routes.includes('POST /api/stories/:id/switch'));
    assert.deepEqual([...routes].sort(), routes, 'sorted, so two servers can be diffed by eye');
    assert.match(String(body.startedAt), /^\d{4}-\d{2}-\d{2}T/);
    // Read straight from package.json (see APP_VERSION in src/server/api.ts),
    // not hand-duplicated — a real semver string, and specifically not the
    // 'unknown' fallback, since this test runs from the checkout that owns
    // that package.json.
    assert.match(String(body.version), /^\d+\.\d+\.\d+$/, 'version should be a real semver string, not the unknown fallback');
  });
});

test('every route the inventory advertises is actually dispatchable', async () => {
  await withServer(async (base) => {
    const { body } = await get(base, '/api/meta');
    // A GET with no parameters must not 404. This catches an inventory that
    // drifts from the table it is generated from — the failure the endpoint
    // exists to prevent, turned back on itself.
    const simpleGets = (body.routes as string[])
      .filter((r) => r.startsWith('GET /') && !r.includes(':'))
      .map((r) => r.slice('GET '.length));
    assert.ok(simpleGets.length > 10);
    for (const path of simpleGets) {
      const res = await fetch(`${base}${path}`);
      assert.notEqual(res.status, 404, `${path} is advertised but not dispatchable`);
    }
  });
});

/**
 * The web client's route list is checked against the *Postgres* server, in
 * `test/pg-api.test.ts`, because that is the server the shipped UI talks to.
 *
 * It deliberately does not run here any more. `REQUIRED_ROUTES` now contains
 * `PUT /api/story/sources`, which this SQLite server does not serve and should not:
 * a world is a file here, so there is nothing for a story to compose. Asserting the
 * new client against the old server would have meant either weakening the client's
 * list (defeating the staleness check it exists for) or adding a route to a code
 * path being retired.
 *
 * The check itself is not lost — see `pg-api.test.ts`'s own version, which asserts
 * the same list against the server that actually serves it, and which caught a real
 * mismatch when the world routes changed shape.
 */

// ------------------------------------------------------------------- worlds
//
// The file-level layer. Unlike the story routes, these need a real directory on
// disk, because a world *is* a directory — so this harness uses a temp root
// rather than `:memory:`.

async function withWorldServer(
  fn: (base: string, cw: CurrentWorld, root: string) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), 'fabulist-api-worlds-'));
  createWorldFile('First World', root);
  const cw = CurrentWorld.open('first-world', root);
  const engine = new Engine({ world: cw.world, providers: new ProviderRegistry(new MockProvider()) });
  const server = createApiServer({
    world: cw.world,
    engine,
    currentStory: cw.stories(),
    currentWorld: cw,
    dataRoot: root,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, cw, root);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    cw.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('the worlds list flags which one is open', async () => {
  await withWorldServer(async (base) => {
    await send(base, 'POST', '/api/worlds', { title: 'Second World' });
    const { status, body } = await get(base, '/api/worlds');
    assert.equal(status, 200);
    const { current, worlds } = body as { current: string; worlds: Array<{ slug: string; current: boolean }> };
    assert.equal(current, 'first-world');
    // The whole point: without a per-row flag the UI cannot tell the open world
    // from the others, which is what made switching look like it did not exist.
    assert.deepEqual(
      worlds.filter((w) => w.current).map((w) => w.slug),
      ['first-world'],
    );
    assert.equal(worlds.length, 2);
    // Fields the library page reads on every row; a missing `sources` crashed it.
    for (const w of worlds as unknown as Array<Record<string, unknown>>) {
      assert.deepEqual(w.sources, []);
      assert.equal(typeof w.edgeCount, 'number');
      assert.equal(w.reading, w.current);
      assert.equal(w.role, 'owner');
    }
  });
});

test('creating a world does not switch to it', async () => {
  await withWorldServer(async (base, cw) => {
    const { status } = await send(base, 'POST', '/api/worlds', { title: 'Elsewhere' });
    assert.equal(status, 201);
    // An accidental click must not navigate away from an in-progress scene.
    assert.equal(cw.slug(), 'first-world', 'still in the world we were reading');
  });
});

test('switching worlds takes effect on the very next request', async () => {
  await withWorldServer(async (base, cw, root) => {
    // Give the second world distinct canon, so a leak would be visible.
    const other = createWorldFile('Other', root);
    const w = World.open(other.dbPath, undefined, other.imagesDir);
    w.graph.upsert({ id: 'char:zed', type: 'Character', name: 'Zed' }, 'canon');
    w.chronicle.setMeta('worldTitle', 'Other');
    w.close();

    const before = await get(base, '/api/state');
    assert.notEqual((before.body as { worldTitle: string }).worldTitle, 'Other');

    const sw = await send(base, 'POST', '/api/worlds/other/switch');
    assert.equal(sw.status, 200);
    assert.equal(cw.slug(), 'other');

    // Through the plain `world` getter every route holds — not via cw directly.
    const after = await get(base, '/api/state');
    assert.equal((after.body as { worldTitle: string }).worldTitle, 'Other', 'no restart needed');
  });
});

test('switching to a world that does not exist 404s and changes nothing', async () => {
  await withWorldServer(async (base, cw) => {
    const { status } = await send(base, 'POST', '/api/worlds/ghost/switch');
    assert.equal(status, 404);
    assert.equal(cw.slug(), 'first-world');
    // The server must still be serving: a close-then-fail-to-open would leave
    // every later request broken until a restart.
    const state = await get(base, '/api/state');
    assert.equal(state.status, 200, 'the open world still answers');
  });
});

test('a world cannot be deleted while it is open', async () => {
  await withWorldServer(async (base) => {
    await send(base, 'POST', '/api/worlds', { title: 'Spare' });
    const { status, body } = await send(base, 'DELETE', '/api/worlds/first-world');
    assert.equal(status, 409);
    assert.match((body as { error: string }).error, /currently open/);
  });
});

test('the only world cannot be deleted, so there is always somewhere to land', async () => {
  await withWorldServer(async (base) => {
    const { status, body } = await send(base, 'DELETE', '/api/worlds/first-world');
    assert.equal(status, 409);
    assert.match((body as { error: string }).error, /only world/);
  });
});

test('deleting another world removes it from the list', async () => {
  await withWorldServer(async (base) => {
    await send(base, 'POST', '/api/worlds', { title: 'Doomed' });
    const del = await send(base, 'DELETE', '/api/worlds/doomed');
    assert.equal(del.status, 200);
    const { body } = await get(base, '/api/worlds');
    assert.deepEqual((body as { worlds: Array<{ slug: string }> }).worlds.map((w) => w.slug), ['first-world']);
  });
});

test('renaming a world updates the title reported by state', async () => {
  await withWorldServer(async (base) => {
    const { status } = await send(base, 'PUT', '/api/worlds/first-world/title', { title: 'Renamed' });
    assert.equal(status, 200);
    const { body } = await get(base, '/api/state');
    assert.equal((body as { worldTitle: string }).worldTitle, 'Renamed');
  });
});

test('world routes 503 when the server has no CurrentWorld configured', async () => {
  await withServer(async (base) => {
    // Same contract as the story routes: a server built without world
    // management says so plainly rather than 404ing or half-working.
    for (const [method, path] of [
      ['POST', '/api/worlds'],
      ['POST', '/api/worlds/x/switch'],
      ['DELETE', '/api/worlds/x'],
    ] as const) {
      const { status } = await send(base, method, path, {});
      assert.equal(status, 503, `${method} ${path}`);
    }
  });
});

test('the stories list flags the one being read', async () => {
  await withMultiStoryServer(async (base, world) => {
    const created = await send(base, 'POST', '/api/stories', { title: 'another' });
    const { body } = await get(base, '/api/stories');
    const rows = body as Array<{ id: string; current: boolean }>;
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.filter((r) => r.current).map((r) => r.id),
      [world.storyId],
      'exactly the open story is flagged, so the UI can stop showing identical rows',
    );
    assert.ok(rows.some((r) => r.id === (created.body as { id: string }).id));
  });
});

// ------------------------------------------------------------- world upload

/**
 * Same shape as `withWorldServer`, but with a real `fakeAuthConfig`
 * (`login on`, since the upload route is admin-gated) sitting in front of a
 * `CurrentWorld` over a real temp directory — a world upload replaces a real
 * file, so unlike the login tests above (`:memory:`) this needs one.
 */
async function withAdminWorldServer(
  usersByCookie: Record<string, { id: string; email: string }>,
  adminEmails: string[],
  fn: (base: string, cw: CurrentWorld, root: string) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), 'fabulist-api-upload-'));
  createWorldFile('First World', root);
  const cw = CurrentWorld.open('first-world', root);
  const engine = new Engine({ world: cw.world, providers: new ProviderRegistry(new MockProvider()) });
  const authConfig = fakeAuthConfig(usersByCookie, adminEmails);
  const server = createApiServer({
    world: cw.world,
    engine,
    currentStory: cw.stories(),
    currentWorld: cw,
    dataRoot: root,
    authConfig,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, cw, root);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    cw.close();
    rmSync(root, { recursive: true, force: true });
  }
}

/** A valid, schema-correct world file's bytes, built the same way a real save would be — for upload fixtures. */
function buildValidWorldBytes(root: string): Buffer {
  const built = createWorldFile('Uploaded', root);
  return readFileSync(built.dbPath);
}

test('uploading a valid file replaces a non-open world\u2019s database', async () => {
  await withAdminWorldServer(
    { 'admin-cookie': { id: 'user_admin', email: 'admin@rast.io' } },
    ['admin@rast.io'],
    async (base, cw, root) => {
      await sendAs(base, 'admin-cookie', 'POST', '/api/worlds', { title: 'Second World' });
      const bytes = buildValidWorldBytes(root);

      const res = await fetch(`${base}/api/worlds/second-world/upload`, {
        method: 'POST',
        headers: cookieHeader('admin-cookie'),
        body: new Uint8Array(bytes),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { slug: string; title: string };
      assert.equal(body.slug, 'second-world');

      // The uploaded file's own title ("Uploaded") is now what the world
      // reports, proving the *file* was actually swapped, not just accepted.
      assert.equal(body.title, 'Uploaded');
      assert.equal(cw.slug(), 'first-world', 'the open world was never touched');

      // The previous (pre-upload) file was kept, not deleted.
      const paths = pathsFor('second-world', root);
      const backups = (await import('node:fs')).readdirSync(paths.dir).filter((f) => f.includes('pre-upload'));
      assert.ok(backups.length >= 1, 'a pre-upload backup of the replaced file exists');
    },
  );
});

test('uploading to the currently open world is refused with 409, and nothing changes on disk', async () => {
  await withAdminWorldServer(
    { 'admin-cookie': { id: 'user_admin', email: 'admin@rast.io' } },
    ['admin@rast.io'],
    async (base, cw, root) => {
      const bytes = buildValidWorldBytes(root);
      const before = readFileSync(pathsFor('first-world', root).dbPath);

      const res = await fetch(`${base}/api/worlds/first-world/upload`, {
        method: 'POST',
        headers: cookieHeader('admin-cookie'),
        body: new Uint8Array(bytes),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { error: string };
      assert.match(body.error, /currently open/);

      const after = readFileSync(pathsFor('first-world', root).dbPath);
      assert.deepEqual(before, after, 'the open world\u2019s file on disk is byte-identical to before the attempt');
      assert.equal(cw.slug(), 'first-world');
    },
  );
});

test('a signed-in non-admin gets 403 on world upload; login off leaves it unrestricted', async () => {
  await withAdminWorldServer(
    { 'alice-cookie': { id: 'user_alice', email: 'alice@x.com' } },
    ['admin@rast.io'],
    async (base, _cw, root) => {
      await sendAs(base, 'alice-cookie', 'POST', '/api/worlds', { title: 'Second World' });
      const bytes = buildValidWorldBytes(root);
      const res = await fetch(`${base}/api/worlds/second-world/upload`, {
        method: 'POST',
        headers: cookieHeader('alice-cookie'),
        body: new Uint8Array(bytes),
      });
      assert.equal(res.status, 403);
    },
  );

  // With login off entirely, the same route is unrestricted — same contract
  // every other admin-gated route already documents.
  await withWorldServer(async (base, cw, root) => {
    await send(base, 'POST', '/api/worlds', { title: 'Second World' });
    const bytes = buildValidWorldBytes(root);
    const res = await fetch(`${base}/api/worlds/second-world/upload`, { method: 'POST', body: new Uint8Array(bytes) });
    assert.equal(res.status, 200);
    void cw;
  });
});

test('a corrupt upload is rejected before anything on disk changes', async () => {
  await withAdminWorldServer(
    { 'admin-cookie': { id: 'user_admin', email: 'admin@rast.io' } },
    ['admin@rast.io'],
    async (base, _cw, root) => {
      await sendAs(base, 'admin-cookie', 'POST', '/api/worlds', { title: 'Second World' });
      const paths = pathsFor('second-world', root);
      const before = readFileSync(paths.dbPath);

      // Not a SQLite file at all — the plainest corruption case, and the one
      // `openDb` itself throws on rather than `PRAGMA integrity_check`.
      const res = await fetch(`${base}/api/worlds/second-world/upload`, {
        method: 'POST',
        headers: cookieHeader('admin-cookie'),
        body: new Uint8Array(Buffer.from("not a sqlite database")),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { error: string };
      assert.match(body.error, /not a valid SQLite database/);

      const after = readFileSync(paths.dbPath);
      assert.deepEqual(before, after, 'the rejected upload never touched the real file');
      assert.ok(!existsSync(`${paths.dbPath}.upload-`), 'no leftover temp candidate file');
    },
  );
});

test('an empty upload body is a plain 400, not a 500 or a silent no-op', async () => {
  await withAdminWorldServer(
    { 'admin-cookie': { id: 'user_admin', email: 'admin@rast.io' } },
    ['admin@rast.io'],
    async (base) => {
      await sendAs(base, 'admin-cookie', 'POST', '/api/worlds', { title: 'Second World' });
      const res = await fetch(`${base}/api/worlds/second-world/upload`, {
        method: 'POST',
        headers: cookieHeader('admin-cookie'),
      });
      assert.equal(res.status, 400);
    },
  );
});

test('a handler that throws after headers are already sent does not crash the server', async () => {
  // Regression test for the outer route-handler catch: it used to call
  // `send()` unconditionally, which throws ERR_HTTP_HEADERS_SENT (and can
  // take the whole process down) when a route has already replied and then
  // fails. The image route is a genuine, non-mocked repro: it writes a 200
  // header and *then* reads the file bytes as the argument to `res.end()`,
  // so a file that exists but cannot be read as a regular file (here, a
  // directory left behind where the image used to be) reproduces the exact
  // "headers sent, then throw" ordering.
  const imagesDir = mkdtempSync(join(tmpdir(), 'fabulist-illus-'));
  try {
    const world = World.open(':memory:', undefined, imagesDir);
    seedWorld(world);
    const engine = new Engine({ world, providers: new ProviderRegistry(new MockProvider()) });
    const server = createApiServer({ world, engine });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    try {
      const illus = world.illustrations.complete(
        world.illustrations.reserve({
          subject: { kind: 'portrait', entityId: world.graph.list({ type: 'Character', limit: 1 })[0]!.id },
          visualStyle: 'drawing',
          prompt: 'a portrait',
          negativePrompt: '',
          seed: 1,
          provider: 'mock',
          createdScene: 1,
        }).id,
        new Uint8Array([0]),
        'image/png',
        1,
      );
      assert.ok(illus, 'precondition: illustration completed with a path');
      const abs = world.illustrations.absolutePath(illus!);
      assert.ok(abs, 'precondition: illustration has an absolute path');
      // Replace the completed file with a directory so `existsSync` still
      // says "yes" but `readFileSync` throws EISDIR — after the 200 header
      // has already been written.
      rmSync(abs!);
      mkdirSync(abs!);

      const broken = await fetch(`${base}/api/illustration/${illus!.id}/image`);
      assert.equal(broken.status, 200, 'headers were already flushed before the read failed');
      await broken.arrayBuffer().catch(() => undefined);

      // The real assertion: the server is still alive and answers normally.
      const { status, body } = await get(base, '/api/state');
      assert.equal(status, 200);
      assert.ok(body, 'server kept serving requests after the failed handler');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      world.close();
    }
  } finally {
    rmSync(imagesDir, { recursive: true, force: true });
  }
});
