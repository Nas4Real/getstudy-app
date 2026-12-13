import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseEvidence, chooseRegion } from '../src/lib/workspace/assistantRouting.ts';

const page = { documentId: 'circuits', page: 86, excerpt: 'Graphique 2 : Chronogramme de la bascule.', mimeType: 'application/pdf' };
const regions = { regions: [{ label: 'Graphique 2', kind: 'graph', x0: 0.1, y0: 0.2, x1: 0.9, y1: 0.7 }] };

test('ordinary questions use text, including questions about a named chapter', () => {
  assert.deepEqual(chooseEvidence('Que mesure le joule ?', [page]), { kind: 'text' });
  assert.deepEqual(chooseEvidence('Qu’est-ce qu’une équation ?', [page]), { kind: 'text' });
});

test('an exact figure label on an identified page selects its region', () => {
  const plan = chooseEvidence('Explique le graphique 2 page 86.', [page]);
  assert.equal(plan.kind, 'visual');
  assert.equal(plan.citation, page);
  assert.equal(chooseRegion(plan, regions)?.ordinal, 1);
  assert.equal(chooseRegion(chooseEvidence('Explique le Graphique 2.', [page]), regions)?.ordinal, 1);
  assert.equal(chooseEvidence('Explique la Fig. 2.', [{ ...page, excerpt: 'Fig. 2 : chronogramme.' }]).kind, 'visual');
  const abbreviated = chooseEvidence('Explique la Fig. 2 page 86.', [page]);
  assert.equal(chooseRegion(abbreviated, { regions: [{ ...regions.regions[0], label: 'Figure 2' }] })?.ordinal, 1);
});

test('axes, legends, or missing labels call for the whole page', () => {
  const axes = chooseEvidence('Quelles sont les unités des axes du graphique 2 ?', [page]);
  assert.equal(axes.kind, 'visual');
  assert.equal(chooseRegion(axes, regions), null);
  const unlabeled = chooseEvidence('Explique le graphique sur cette page.', [page]);
  assert.equal(unlabeled.kind, 'visual');
  assert.equal(chooseRegion(unlabeled, regions), null);
});

test('ambiguous pages stay unresolved unless the question identifies a unique page', () => {
  const anotherPage = { ...page, page: 87, excerpt: 'Autre figure.', documentId: 'other' };
  assert.deepEqual(chooseEvidence('Explique le graphique.', [page, anotherPage]), { kind: 'unresolved' });
  assert.equal(chooseEvidence('Explique le graphique à la page 86.', [page, anotherPage]).citation, page);
  assert.deepEqual(chooseEvidence('Explique le graphique page 90.', [page, anotherPage]), { kind: 'unresolved' });
  assert.deepEqual(chooseEvidence('Explique le graphique 9.', [page]), { kind: 'unresolved' });
});

test('duplicate named regions are ambiguous for a tight crop', () => {
  const plan = chooseEvidence('Explique le graphique 2.', [page]);
  assert.equal(chooseRegion(plan, { regions: [...regions.regions, ...regions.regions] }), 'ambiguous');
});

test('an image-backed source uses a whole-page image without a caption', () => {
  const photo = { ...page, page: 1, mimeType: 'image/png' };
  const plan = chooseEvidence('Lis la réponse au premier exercice.', [photo]);
  assert.equal(plan.kind, 'visual');
  assert.equal(chooseRegion(plan, regions), null);
});
