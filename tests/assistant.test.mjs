// Teste web/assistant.js : conseils et tâches proposées calculés localement, sans aucun accès réseau.
// Usage : node tests/assistant.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { analyze } from '../web/assistant.js';

const TODAY = '2026-12-17';
const t = (title, o = {}) => ({ title, desc: '', category: 'conception', status: 'todo', assignees: [], start: '', due: '', ...o });
const P = (o = {}) => ({ name: 'Refonte', objectives: [], criteria: 'Site en ligne', scope: '', end: '', members: [{}], tasks: [], ...o });
const has = (r, re) => r.advice.some((a) => re.test(a));

// --- Garantie : ce module ne peut pas envoyer de données ------------------------------------------------------------
const src = fs.readFileSync(new URL('../web/assistant.js', import.meta.url), 'utf8');
assert.ok(!/\bfetch\b|XMLHttpRequest|WebSocket|sendBeacon|EventSource|import\s|import\(|document\.|window\.|localStorage/.test(src.replace(/\/\/.*$/gm, '')),
  'assistant.js ne doit ni importer de module, ni toucher au réseau, au DOM ou au stockage');
console.log('ok  aucun accès réseau, DOM ou stockage dans le module');

// --- Projet vide ----------------------------------------------------------------------------------------------------
let r = analyze(P({ criteria: '' }), TODAY);
assert.ok(has(r, /aucune tâche/i) && has(r, /critères de réussite/i) && has(r, /Aucun objectif/));
assert.ok(r.tasks.length >= 3, 'tâches types proposées');
assert.deepEqual([...new Set(r.tasks.map((x) => x.category))].sort(), ['conception', 'developpement', 'tests']);
console.log('ok  projet vide : conseils de démarrage et tâches types');

// --- Objectifs ------------------------------------------------------------------------------------------------------
r = analyze(P({ objectives: ['Maquettes validées', 'Site en ligne'], tasks: [t('Faire les maquettes validées')] }), TODAY);
assert.ok(!r.tasks.some((x) => x.title === 'Maquettes validées'), 'objectif déjà couvert par une tâche : pas reproposé');
assert.ok(r.tasks.some((x) => x.title === 'Site en ligne' && x.category === 'conception'), 'objectif sans tâche : proposé');
console.log('ok  objectifs : seuls ceux sans tâche correspondante sont proposés');

// --- Retards, dispersion, dates, responsables -----------------------------------------------------------------------
r = analyze(P({
  members: [{}, {}],
  tasks: [t('Ancienne', { due: '2026-12-01', category: 'developpement' }), t('Récente', { due: '2026-12-10', category: 'tests' }),
    t('A', { status: 'doing' }), t('B', { status: 'doing' }), t('C', { status: 'doing' }), t('D', { status: 'doing' }), t('E', { status: 'doing' })],
}), TODAY);
assert.ok(has(r, /2 tâches sont en retard.*« Ancienne »/), 'retard compté, plus ancienne citée');
assert.ok(has(r, /5 tâches sont « En cours »/));
assert.ok(has(r, /n'ont pas d'échéance/));
assert.ok(has(r, /ne sont affectées à personne/));
r = analyze(P({ members: [{}], tasks: [t('A'), t('B'), t('C')] }), TODAY);
assert.ok(!has(r, /affectées à personne/), 'projet à une seule personne : pas de conseil d\'affectation');
console.log('ok  retards, dispersion, échéances manquantes, responsables');

// --- Date de fin, équilibre, tests ----------------------------------------------------------------------------------
r = analyze(P({ end: '2026-12-01', tasks: [t('X')] }), TODAY);
assert.ok(has(r, /date de fin prévue.*dépassée/));
r = analyze(P({ end: '2026-12-20', tasks: [t('X')] }), TODAY);
assert.ok(has(r, /Il reste 3 jours/));
r = analyze(P({ end: '2026-12-18', tasks: [t('X')] }), TODAY);
assert.ok(has(r, /Il reste 1 jour avant/), 'singulier');
r = analyze(P({ tasks: [t('Dev 1', { category: 'developpement', status: 'done' }), t('Dev 2', { category: 'developpement', status: 'done' })] }), TODAY);
assert.ok(has(r, /aucun test n'est prévu/) && has(r, /Aucune tâche en Conception ni en Tests/));
assert.ok(r.tasks.some((x) => x.category === 'tests'), 'recette proposée quand il n\'y a pas de tests');
console.log('ok  fin de projet, catégories vides, développement sans tests');

// --- Projet terminé -------------------------------------------------------------------------------------------------
r = analyze(P({ objectives: ['But'], tasks: [t('But atteint', { status: 'done' }), t('Dev', { status: 'done', category: 'developpement' }), t('Test', { status: 'done', category: 'tests' })] }), TODAY);
assert.ok(has(r, /Toutes les tâches sont terminées/));
assert.equal(r.tasks.length, 0, 'rien à proposer quand tout est couvert');
console.log('ok  projet terminé : félicitations sans tâches inutiles');

// --- Robustesse et plafonds -----------------------------------------------------------------------------------------
assert.doesNotThrow(() => analyze({}, TODAY));
assert.doesNotThrow(() => analyze({ tasks: [{ title: 'sans champs' }], objectives: [null, '', 'ok'], members: null }, TODAY));
r = analyze(P({ objectives: Array.from({ length: 20 }, (_, i) => 'Objectif ' + i) }), TODAY);
assert.ok(r.tasks.length <= 8 && r.advice.length <= 6, 'plafonds de sortie');
assert.ok(r.tasks.every((x) => x.title.length <= 120 && x.desc.length <= 300));
const dup = analyze(P({ objectives: ['Même titre', 'même  TITRE'] }), TODAY).tasks.filter((x) => x.title.toLowerCase().startsWith('même'));
assert.equal(dup.length, 1, 'pas de doublon, casse et espaces ignorés');
const html = analyze(P({ objectives: ['<img src=x onerror=alert(1)>'] }), TODAY);
assert.equal(html.tasks[0].title, '<img src=x onerror=alert(1)>', 'texte conservé tel quel : l\'interface ne l\'interprète jamais comme du HTML');
console.log('ok  entrées incomplètes, plafonds, doublons');

console.log('\nTOUS LES TESTS DE L\'ASSISTANT OK');
