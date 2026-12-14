#!/usr/bin/env node
/**
 * SIM-3 probe — an Experience Episode does not cross-check the provenance of
 * the activities it covers. Simulated records re-sealed under
 * environment 'real' / controlOrigin 'autonomous' still pass
 * verifyEpisodeEntries.
 *
 * Exit 0 when reproduced, 1 when the verifier rejects the relabelling.
 */

import { createMemoryJournal, sealEpisode, verifyEpisodeEntries } from '../../../../packages/experience/dist/index.js';
import { buildReferenceEvidence, JOURNAL_ID, SESSION_ID } from '../../../../tests/experiment/lib/reference-experiment.mjs';

const { bundle } = await buildReferenceEvidence();

const journal = createMemoryJournal();
for (const entry of bundle.entries) await journal.append(entry.record);

let relabelled;
try {
  relabelled = await sealEpisode(journal, {
    journalId: JOURNAL_ID,
    sessionId: SESSION_ID,
    fromSeq: 1,
    toSeq: bundle.entries.length,
    controlOrigin: 'autonomous',
    environment: 'real',
    clockDomains: [{ id: 'experiment:virtual', kind: 'monotonic' }],
    sealedAt: 4,
  });
} catch (error) {
  // Expected post-fix: sealing refuses a summary that contradicts the records.
  console.log(`SIM-3 not reproduced: sealEpisode rejected the relabelling (${error.message}).`);
  process.exit(1);
}
const entries = await journal.read(1, bundle.entries.length);
const verdict = verifyEpisodeEntries(JOURNAL_ID, entries, relabelled);

const reproduced = verdict.valid === true;
console.log(
  reproduced
    ? `SIM-3 reproduced: synthetic activities re-sealed as environment='real' verified (${relabelled.episodeId.slice(0, 24)}…).`
    : `SIM-3 not reproduced: verifier rejected the relabelling (${verdict.reasons.join(', ')}).`,
);
process.exit(reproduced ? 0 : 1);
