/**
 * What a turn leaves behind, on both engines.
 *
 * Every case here is a way the world used to drift from the story: the player
 * walks somewhere and the scene stays put, a death erases who died, an
 * out-of-character note is played as an action. Both engines run the same cases
 * because each fix lives in two files.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedConsequences, tickConsequences } from '../src/consequence/propagate.ts';
import * as pgPropagate from '../src/consequence/propagate-pg.ts';
import type { CharacterSheet } from '../src/domain/types.ts';
import { loadFrameData, buildExtractFrame as pgExtractFrame, buildNarratorFrame as pgNarratorFrame } from '../src/frame/builders-pg.ts';
import { buildExtractFrame, buildNarratorFrame } from '../src/frame/builders.ts';
import { tokenizerFor } from '../src/frame/tokenizer.ts';
import { makeProseGate } from '../src/lint/gate.ts';
import { Engine as PgEngine } from '../src/loop/engine-pg.ts';
import { Engine } from '../src/loop/engine.ts';
import { MockProvider } from '../src/providers/mock.ts';
import { ProviderRegistry, type CompletionRequest, type CompletionResult } from '../src/providers/provider.ts';
import { World as PgWorld } from '../src/store/index-pg.ts';
import { World } from '../src/store/index.ts';
import { createStory } from '../src/store/world-pg.ts';
import { makeWorld, withPg } from './pg-harness.ts';

type AnyWorld = World | PgWorld;

/** The mock, with chosen roles answered from a script. */
class Scripted extends MockProvider {
  answers: Partial<Record<string, unknown>> = {};
  prompts: Record<string, string> = {};

  override async complete(req: CompletionRequest): Promise<CompletionResult> {
    this.prompts[req.role] = req.messages.map((m) => m.content).join('\n');
    const res = await super.complete(req);
    const scripted = this.answers[req.role];
    if (scripted === undefined) return res;
    if (scripted instanceof Error) throw scripted;
    return { ...res, text: typeof scripted === 'string' ? scripted : JSON.stringify(scripted) };
  }
}

const sheet = (entityId: string, locationId: string, over: Partial<CharacterSheet> = {}): CharacterSheet => ({
  entityId,
  identity: { goals: [], wounds: [], fears: [], allegiances: [], competencies: [], secrets: [], arc: '' },
  contract: { vows: [], drives: [], breakingPoint: '', costOfBreak: '' },
  voice: { diction: '', tics: [], samples: [], never: [] },
  condition: { locationId, mood: '', injuries: [], inventory: [], intent: '', presentWith: [] },
  appearance: { description: '', attire: '', markers: [], referenceImagePath: null, seed: null },
  locks: [],
  isPlayer: false,
  ...over,
});

async function seed(world: AnyWorld): Promise<void> {
  const add = (id: string, type: 'Character' | 'Location', name: string, summary: string) =>
    world.graph.upsert({ id, type, name, summary, props: { age: 40 }, depthLevel: 2, salience: 0.9 });
  await add('loc:scriptorium', 'Location', 'The Scriptorium', 'Twelve desks.');
  await add('loc:harbour', 'Location', 'The Harbour', 'Salt and rope.');
  await add('char:anselm', 'Character', 'Anselm', 'A copyist.');
  await add('char:tem', 'Character', 'Tem', 'A novice.');
  await add('char:vela', 'Character', 'Vela', 'A smuggler.');
  await world.graph.assertEdge({ subject: 'char:tem', predicate: 'TRUSTS', object: 'char:anselm', weight: 0.9 }, 1);
  await world.graph.assertEdge({ subject: 'loc:harbour', predicate: 'CONNECTS_TO', object: 'loc:scriptorium', weight: 0.9 }, 1);
  const anselm = sheet('char:anselm', 'loc:scriptorium', { isPlayer: true });
  anselm.condition.presentWith = ['char:tem'];
  anselm.contract.vows = [{ id: 'silence', text: 'keep the silence', rank: 2, broken: false, brokenScene: null }];
  await world.cast.put(anselm);
  await world.cast.put(sheet('char:tem', 'loc:scriptorium'));
  await world.cast.put(sheet('char:vela', 'loc:harbour'));
  await world.session.set({ playerCharacterId: 'char:anselm', currentLocationId: 'loc:scriptorium', scene: 1, turn: 0 });
}

interface Rig {
  world: AnyWorld;
  provider: Scripted;
  engine: Engine | PgEngine;
  pg: boolean;
}

function bothEngines(name: string, run: (rig: Rig) => Promise<void>): void {
  const proseGate = makeProseGate({ rewrite: true });
  test(`${name} (sqlite)`, async () => {
    const world = World.open(':memory:');
    await seed(world);
    const provider = new Scripted();
    await run({ world, provider, engine: new Engine({ world, providers: new ProviderRegistry(provider), proseGate }), pg: false });
    world.close();
  });
  test(`${name} (postgres)`, async (t) => {
    const ran = await withPg(async (db) => {
      const story = await createStory(db, { title: 'A story', worldIds: [await makeWorld(db, 'verrow', 'Saint Verrow')] });
      const world = await PgWorld.forStory(db, story.id);
      await seed(world);
      const provider = new Scripted();
      await run({ world, provider, engine: new PgEngine({ world, db, providers: new ProviderRegistry(provider), proseGate }), pg: true });
    });
    if (!ran) t.skip('no test database configured');
  });
}

const delta = (over: Record<string, unknown> = {}) => ({
  events: [{ text: 'Anselm acts.', participants: ['char:anselm'], locationId: 'loc:scriptorium', significance: 0.3 }],
  sceneAdvance: false,
  ...over,
});
const move = (entityId: string, locationId: string) => ({ entityId, patch: { locationId } });

async function cast({ world, pg }: Rig): Promise<string> {
  const session = await world.session.get();
  const ctx = { session, tokenizer: tokenizerFor(4), budget: 20_000 };
  if (!pg) return buildNarratorFrame({ ...ctx, world: world as World }).text;
  return pgNarratorFrame({ ...ctx, world: world as PgWorld }, await loadFrameData(world as PgWorld, session)).text;
}
const stage = (frame: string) => /<present-cast>([\s\S]*?)<\/present-cast>/.exec(frame)?.[1] ?? '';

bothEngines('the scene follows the player to where the prose leaves them', async (rig) => {
  rig.provider.answers.extract = delta({ conditionUpdates: [move('char:anselm', 'The Harbour')] });
  const out = await rig.engine.takeTurn('i walk down to the harbour');
  assert.equal(out.kind, 'narrated');
  assert.equal((await rig.world.session.get()).currentLocationId, 'loc:harbour');
  const onStage = stage(await cast(rig));
  assert.match(onStage, /Vela/, 'whoever is at the new place is on stage');
  assert.doesNotMatch(onStage, /Tem/, 'and whoever stayed behind is not');
});

bothEngines('a companion who moves with the player stays on stage', async (rig) => {
  rig.provider.answers.extract = delta({
    conditionUpdates: [move('char:anselm', 'loc:harbour'), move('char:tem', 'loc:harbour')],
    sceneAdvance: true,
  });
  await rig.engine.takeTurn('i take tem down to the harbour');
  assert.match(stage(await cast(rig)), /Tem/);
  const scenes = await rig.world.chronicle.scenes();
  assert.equal(scenes.find((s) => s.scene === 2)?.locationId, 'loc:harbour');
});

bothEngines('a move to somewhere that is not a place is ignored', async (rig) => {
  rig.provider.answers.extract = delta({ conditionUpdates: [move('char:anselm', 'char:vela'), move('char:anselm', 'loc:nowhere')] });
  assert.equal((await rig.engine.takeTurn('i go')).kind, 'narrated');
  assert.equal((await rig.world.session.get()).currentLocationId, 'loc:scriptorium');
  assert.equal((await rig.world.cast.get('char:anselm'))?.condition.locationId, 'loc:scriptorium');
});

bothEngines('a badly shaped condition patch cannot break later turns', async (rig) => {
  rig.provider.answers.extract = delta({
    conditionUpdates: [{ entityId: 'char:anselm', patch: { injuries: 'cut hand', mood: 7, inventory: null, colour: 'red' } }],
  });
  await rig.engine.takeTurn('i cut my hand');
  const condition = (await rig.world.cast.get('char:anselm'))!.condition;
  assert.deepEqual(condition.injuries, ['cut hand']);
  assert.equal(condition.mood, '');
  assert.equal('colour' in condition, false);
  assert.equal((await rig.engine.takeTurn('i bind it')).kind, 'narrated', 'the sheet still renders');
});

bothEngines('recording a death keeps what was known about the dead', async (rig) => {
  rig.provider.answers.extract = delta({
    entityUpserts: [{ id: 'char:tem', type: 'Character', name: 'Tem', summary: '', status: 'Deceased' }],
  });
  await rig.engine.takeTurn('tem falls');
  const tem = (await rig.world.graph.get('char:tem'))!;
  assert.equal(tem.props.status, 'dead');
  assert.equal(tem.props.age, 40);
  assert.equal(tem.summary, 'A novice.');
  assert.equal(tem.depthLevel, 2);
});

bothEngines('an out-of-character note becomes a directive, not a turn', async (rig) => {
  const out = await rig.engine.takeTurn('ooc: slow this down');
  assert.equal(out.kind, 'answered');
  assert.match(out.kind === 'answered' ? out.text : '', /slow this down/);
  assert.deepEqual((await rig.world.directives.active()).map((d) => d.text), ['slow this down']);
  assert.equal((await rig.world.chronicle.turns()).length, 0);
});

bothEngines('a directive retires once its scenes have passed', async (rig) => {
  await rig.world.directives.create({
    text: 'slow down', scope: 'scene', strength: 'push', lifetimeScenes: 1, status: 'active', createdScene: 1,
  });
  await rig.engine.takeTurn('i wait');
  assert.equal((await rig.world.directives.active()).length, 1);
  rig.provider.answers.extract = delta({ sceneAdvance: true });
  await rig.engine.takeTurn('i sleep until morning');
  assert.equal((await rig.world.directives.active()).length, 0);
});

bothEngines('what the referee spawns is stored with the turn, and only if it commits', async (rig) => {
  rig.provider.answers.referee = {
    ruling: 'allow', reasoning: '', cost: null,
    spawn: [
      { type: 'tavern', name: 'Таверна', summary: 'Low beams.' },
      { type: 'Location', name: 'the harbour', summary: 'A duplicate.' },
    ],
  };
  rig.provider.answers.extract = { events: [], sceneAdvance: false };
  assert.equal((await rig.engine.takeTurn('i look for a tavern')).kind, 'blocked');
  assert.equal(await rig.world.graph.get('concept:таверна'), undefined, 'a blocked turn leaves nothing behind');
  assert.match(rig.provider.prompts.extract!, /concept:таверна = Таверна/, 'the extractor is told the id');

  delete rig.provider.answers.extract;
  assert.equal((await rig.engine.takeTurn('i look for a tavern')).kind, 'narrated');
  assert.equal((await rig.world.graph.get('concept:таверна'))?.summary, 'Low beams.');
  assert.equal(await rig.world.graph.get('loc:the-harbour'), undefined, 'a known place is not made twice');
});

bothEngines('a blocked external narration can be fixed and committed with the same token', async (rig) => {
  const proposed = await rig.engine.takeTurn('i wait', { narrateExternally: true });
  assert.equal(proposed.kind, 'awaiting-narration');
  if (proposed.kind !== 'awaiting-narration') return;
  rig.provider.answers.extract = { events: [], sceneAdvance: false };
  assert.equal((await rig.engine.commitExternalNarration(proposed.resumeToken, 'He waited.')).kind, 'blocked');
  rig.provider.answers.extract = delta();
  assert.equal((await rig.engine.commitExternalNarration(proposed.resumeToken, 'He waited.')).kind, 'narrated');
  await assert.rejects(() => rig.engine.commitExternalNarration(proposed.resumeToken, 'Again.'), /no pending narration/);
});

const TELLS = 'He let out a breath he didn’t know he was holding. Something unspoken passed between them. Her jaw clenched. A shiver ran down his spine.';

bothEngines('prose that trips the gate is rewritten by the humanize provider', async (rig) => {
  rig.provider.answers.narrate = TELLS;
  const clean = 'He breathed out and looked at the ink on his thumb. She did not say anything, and neither did he, and the lamp went on burning.';
  rig.provider.answers.humanize = `Stock gestures throughout.\n---\n${clean}`;
  const out = await rig.engine.takeTurn('i wait');
  assert.equal(out.kind === 'narrated' && out.prose, clean);

  rig.provider.answers.humanize = 'Stock gestures throughout. I would cut the breath and the jaw, then let the silence stand on its own.';
  const unsplit = await rig.engine.takeTurn('i wait');
  assert.equal(unsplit.kind === 'narrated' && unsplit.prose, TELLS, 'a critique with no separator never reaches the book');

  rig.provider.answers.humanize = new Error('provider down');
  const failed = await rig.engine.takeTurn('i wait');
  assert.equal(failed.kind === 'narrated' && failed.prose, TELLS, 'a failed rewrite does not lose the turn');
});

bothEngines('the extractor is shown the ids, vows and relations its rules rely on', async (rig) => {
  const session = await rig.world.session.get();
  const ctx = { session, tokenizer: tokenizerFor(4), budget: 20_000 };
  const { text } = rig.pg
    ? pgExtractFrame({ ...ctx, world: rig.world as PgWorld }, await loadFrameData(rig.world as PgWorld, session), 'Prose.')
    : buildExtractFrame({ ...ctx, world: rig.world as World }, 'Prose.');
  assert.match(text, /loc:harbour = The Harbour \(Location\)/, 'a neighbouring place');
  assert.match(text, /char:vela = Vela/, 'someone elsewhere');
  assert.match(text, /vowId=silence/);
  assert.match(text, /char:tem TRUSTS char:anselm/);
});

bothEngines('an immediate reaction is pending arrival for one turn before it lands', async ({ world, pg }) => {
  const event = await world.chronicle.addEvent({
    scene: 1, turn: 1, text: 'Anselm is struck.', participants: ['char:anselm'], locationId: 'loc:scriptorium',
    significance: 0.9, visibility: 'onscreen', fromConsequenceId: null,
  });
  const seedIt = async () =>
    pg ? pgPropagate.seedConsequences(world as PgWorld, { events: [] } as never, [event]) : seedConsequences(world as World, { events: [] } as never, [event]);
  const tick = async () => (pg ? pgPropagate.tickConsequences(world as PgWorld) : tickConsequences(world as World));
  const [tem] = (await seedIt()).filter((c) => c.actorId === 'char:tem');
  assert.equal(tem?.trigger.kind, 'immediate');
  assert.ok((await tick()).ripened.includes(tem.id), 'the Director reads what is ripening');
  assert.ok((await tick()).fired.some((f) => f.consequence.id === tem.id));
});

bothEngines('rumours do not reach places', async ({ world, pg }) => {
  const fact = await world.chronicle.addFact('The codex is a copy.', 1);
  await world.graph.assertEdge({ subject: 'char:anselm', predicate: 'WORKS_AT', object: 'loc:scriptorium', weight: 1 }, 1);
  await world.chronicle.setKnowledge(fact.id, 'char:anselm', 'knows', 1);
  if (pg) await pgPropagate.tickConsequences(world as PgWorld);
  else tickConsequences(world as World);
  const heard = (await world.chronicle.knowersOf(fact.id)).map((k) => k.entityId);
  assert.ok(heard.includes('char:tem'));
  assert.ok(!heard.includes('loc:scriptorium'));
});
