import { createJournal, MemoryStore } from '@totemsdk/storage';
import {
  computeEpisodeId,
  deriveControlOrigin,
  deriveEnvironment,
  sealEpisode,
  verifyEpisode,
  verifyEpisodeEntries,
} from '@totemsdk/experience';
import type { ExperienceActivity } from '@totemsdk/experience';

const NOW = 1_795_856_400_000;
const CLOCK = { id: 'clock.wall', kind: 'wall', uncertaintyMs: 50 } as const;

function makeJournal(id: string) {
  return createJournal<ExperienceActivity>(new MemoryStore(), {
    namespace: `totem_journal:${id}:`,
    requireAckMode: 'volatile',
  });
}

function activity(
  kind: ExperienceActivity['kind'],
  at: number,
  overrides: Partial<ExperienceActivity> = {},
): ExperienceActivity {
  return {
    kind,
    clock: { clockDomainId: 'clock.wall', at, uncertaintyMs: 50 },
    controlOrigin: 'human-demonstration',
    environment: 'real',
    ...overrides,
  };
}

describe('Experience Episode', () => {
  it('seals and verifies a bounded interval', async () => {
    const journal = makeJournal('exp.seal');
    await journal.append(activity('observation', NOW));
    await journal.append(activity('authorization-reference', NOW + 1000));
    await journal.append(activity('action-state-transition', NOW + 2000));

    const episode = await sealEpisode(journal, {
      journalId: 'exp.seal',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 3,
      controlOrigin: 'human-demonstration',
      environment: 'real',
      clockDomains: [CLOCK],
      sealedAt: NOW + 3000,
    });

    expect(episode.interval.recordCount).toBe(3);
    expect(episode.episodeId.startsWith('totem:episode:')).toBe(true);
    expect((await verifyEpisode(journal, 'exp.seal', episode)).valid).toBe(true);
  });

  it('later appends do not alter an existing episode', async () => {
    const journal = makeJournal('exp.append');
    await journal.append(activity('observation', NOW));
    const episode = await sealEpisode(journal, {
      journalId: 'exp.append',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 1,
      controlOrigin: 'human-demonstration',
      environment: 'real',
      clockDomains: [CLOCK],
      sealedAt: NOW + 1,
    });
    const before = episode.intervalDigest;

    await journal.append(activity('observation', NOW + 10));

    expect(episode.intervalDigest).toBe(before);
    expect((await verifyEpisode(journal, 'exp.append', episode)).valid).toBe(true);
  });

  it('does not confuse two journals with overlapping seq', async () => {
    const a = makeJournal('exp.a');
    await a.append(activity('observation', NOW));
    const episodeA = await sealEpisode(a, {
      journalId: 'exp.a',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 1,
      controlOrigin: 'human-demonstration',
      environment: 'real',
      clockDomains: [CLOCK],
      sealedAt: NOW + 1,
    });

    const b = makeJournal('exp.b');
    await b.append(activity('observation', NOW));

    const result = await verifyEpisode(b, 'exp.b', episodeA);
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain('JOURNAL_MISMATCH');
  });

  it('detects a tampered in-interval entry', async () => {
    const journal = makeJournal('exp.tamper');
    await journal.append(activity('observation', NOW));
    await journal.append(activity('authorization-reference', NOW + 1000));
    const episode = await sealEpisode(journal, {
      journalId: 'exp.tamper',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 2,
      controlOrigin: 'human-demonstration',
      environment: 'real',
      clockDomains: [CLOCK],
      sealedAt: NOW + 2000,
    });

    const entries = await journal.read(1, 2);
    const tampered = entries.map((entry, index) =>
      index === 0
        ? { ...entry, record: { ...entry.record, kind: 'recording-gap' as const } }
        : entry,
    );

    const result = verifyEpisodeEntries('exp.tamper', tampered, episode);
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain('INTERVAL_DIGEST_MISMATCH');
  });

  it('composes without an actor (actorDisclosure none)', async () => {
    const journal = makeJournal('exp.anon');
    await journal.append({
      kind: 'observation',
      clock: { clockDomainId: 'clock.wall', at: NOW },
      controlOrigin: 'autonomous',
      environment: 'real',
    });

    const episode = await sealEpisode(journal, {
      journalId: 'exp.anon',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 1,
      controlOrigin: 'autonomous',
      environment: 'real',
      clockDomains: [CLOCK],
      actorDisclosure: 'none',
      sealedAt: NOW + 1,
    });

    expect(episode.actorDisclosure).toBe('none');
    expect((await verifyEpisode(journal, 'exp.anon', episode)).valid).toBe(true);
  });

  it('rejects an actorRef when actorDisclosure is none', async () => {
    const journal = makeJournal('exp.anon2');
    await journal.append({
      kind: 'observation',
      clock: { clockDomainId: 'clock.wall', at: NOW },
      controlOrigin: 'autonomous',
      environment: 'real',
      actorRef: { owner: 'totem', namespace: 'entity', id: 'entity-1' },
    });

    const episode = await sealEpisode(journal, {
      journalId: 'exp.anon2',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 1,
      controlOrigin: 'autonomous',
      environment: 'real',
      clockDomains: [CLOCK],
      actorDisclosure: 'none',
      sealedAt: NOW + 1,
    });

    const result = await verifyEpisode(journal, 'exp.anon2', episode);
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain('ACTOR_DISCLOSURE_CONTRADICTION');
  });

  it('refuses to seal synthetic records as a real Episode', async () => {
    const journal = makeJournal('exp.synthetic');
    await journal.append(activity('observation', NOW, { environment: 'simulated' }));

    await expect(sealEpisode(journal, {
      journalId: 'exp.synthetic',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 1,
      controlOrigin: 'human-demonstration',
      environment: 'real',
      clockDomains: [CLOCK],
      sealedAt: NOW + 1,
    })).rejects.toThrow(/contradicts its records/);
  });

  it('detects a forged real Episode even with a recomputed episode id', async () => {
    const journal = makeJournal('exp.forged');
    await journal.append(activity('observation', NOW, { environment: 'simulated' }));
    const genuine = await sealEpisode(journal, {
      journalId: 'exp.forged',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 1,
      controlOrigin: 'human-demonstration',
      environment: 'simulated',
      clockDomains: [CLOCK],
      sealedAt: NOW + 1,
    });
    const forged = {
      ...genuine,
      environment: 'real' as const,
    };
    forged.episodeId = computeEpisodeId(
      forged.sessionId,
      forged.journalId,
      forged.intervalDigest,
      forged.controlOrigin,
      forged.environment,
      forged.actorDisclosure,
    );

    const entries = await journal.read(1, 1);
    const result = verifyEpisodeEntries('exp.forged', entries, forged);
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain('ENVIRONMENT_CLASSIFICATION_MISMATCH');
  });

  it('derives hybrid for mixed real and simulated activity', async () => {
    const journal = makeJournal('exp.hybrid');
    await journal.append(activity('observation', NOW, { environment: 'real' }));
    await journal.append(activity('observation', NOW + 1, { environment: 'simulated' }));
    const entries = await journal.read(1, 2);
    expect(deriveEnvironment(entries)).toBe('hybrid');

    const episode = await sealEpisode(journal, {
      journalId: 'exp.hybrid',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 2,
      controlOrigin: 'human-demonstration',
      environment: 'hybrid',
      clockDomains: [CLOCK],
      sealedAt: NOW + 2,
    });
    expect((await verifyEpisode(journal, 'exp.hybrid', episode)).valid).toBe(true);
  });

  it('derives mixed control origin when the covered activities change origin', async () => {
    const journal = makeJournal('exp.origin');
    await journal.append(activity('observation', NOW, { controlOrigin: 'human-demonstration' }));
    await journal.append(activity('observation', NOW + 1, { controlOrigin: 'autonomous' }));
    const entries = await journal.read(1, 2);
    expect(deriveControlOrigin(entries)).toBe('mixed');
  });

  it('keeps an incomplete interval explicitly incomplete', async () => {
    const journal = makeJournal('exp.gap');
    await journal.append(activity('observation', NOW));
    await journal.append(activity('observation', NOW + 1000));
    const episode = await sealEpisode(journal, {
      journalId: 'exp.gap',
      sessionId: 'session-1',
      fromSeq: 1,
      toSeq: 2,
      controlOrigin: 'human-demonstration',
      environment: 'real',
      clockDomains: [CLOCK],
      completeness: {
        complete: false,
        gaps: [{ fromSeq: 2, toSeq: 2, reason: 'sensor dropout' }],
      },
      sealedAt: NOW + 2000,
    });

    expect(episode.completeness.complete).toBe(false);
    expect((await verifyEpisode(journal, 'exp.gap', episode)).valid).toBe(true);
  });
});
