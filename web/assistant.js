// Assistant du projet : règles locales, sans modèle ni appel réseau.
// Les données du projet ne quittent JAMAIS le navigateur : ce module est pur (aucune entrée/sortie), il lit le projet affiché
// et renvoie des conseils et des tâches proposées. Voir tests/assistant.test.mjs.

const MAX_ADVICE = 6;
const MAX_TASKS = 8;
const DAY = 864e5;

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const dayNum = (s) => Math.round(Date.parse(s + 'T00:00:00Z') / DAY);
const plural = (n, one, many) => (n > 1 ? many : one);

const LABELS = { conception: 'Conception', developpement: 'Développement', tests: 'Tests' };

// Tâches types proposées quand une catégorie est vide. Génériques par nature : l'assistant ne comprend pas le sujet du projet.
const STARTERS = {
  developpement: [
    ['Découper le travail en petites tâches réalisables', 'Lister les fonctionnalités à produire et les répartir entre les membres.'],
    ['Mettre en place l\'environnement de travail', 'Dépôt, outils et accès nécessaires à toute l\'équipe.'],
  ],
  tests: [
    ['Rédiger le plan de recette', 'Lister les cas à vérifier pour valider chaque critère de réussite.'],
    ['Faire une revue avec les parties prenantes', 'Présenter l\'avancement et recueillir les retours avant la fin.'],
  ],
  conception: [
    ['Préciser le périmètre et les priorités', 'Décider ce qui est inclus, ce qui ne l\'est pas, et dans quel ordre.'],
  ],
};

/**
 * Analyse un projet tel que le fournit le magasin ({ name, objectives, criteria, scope, end, members, tasks }).
 * « today » = 'AAAA-MM-JJ'. Renvoie { advice: string[], tasks: { title, desc, category }[] }, jamais d'exception.
 */
export function analyze(p, today) {
  const tasks = Array.isArray(p.tasks) ? p.tasks : [];
  const objectives = Array.isArray(p.objectives) ? p.objectives.filter(Boolean) : [];
  const advice = [];
  const proposals = [];
  const known = new Set(tasks.map((t) => norm(t.title)));
  const propose = (title, desc, category) => {
    const key = norm(title);
    if (!title || known.has(key) || proposals.length >= MAX_TASKS) return;
    known.add(key);
    proposals.push({ title: title.slice(0, 120), desc: desc.slice(0, 300), category });
  };

  if (!tasks.length) {
    advice.push('Le projet n\'a encore aucune tâche : découpez-le en petites étapes concrètes pour pouvoir suivre la progression.');
  }

  const open = tasks.filter((t) => t.status !== 'done');
  const late = open.filter((t) => t.due && t.due < today);
  if (late.length) {
    const oldest = late.slice().sort((a, b) => a.due.localeCompare(b.due))[0];
    advice.push(`${late.length} ${plural(late.length, 'tâche est', 'tâches sont')} en retard, la plus ancienne étant « ${oldest.title} » : replanifiez-${plural(late.length, 'la', 'les')} ou découpez-${plural(late.length, 'la', 'les')}.`);
  }

  const doing = tasks.filter((t) => t.status === 'doing');
  if (doing.length >= 5 && doing.length > open.length / 2) {
    advice.push(`${doing.length} tâches sont « En cours » en même temps : terminer avant de commencer limite la dispersion.`);
  }

  const noDue = open.filter((t) => !t.due);
  if (open.length >= 3 && noDue.length >= Math.ceil(open.length / 2)) {
    advice.push(`${noDue.length} tâches à terminer n'ont pas d'échéance : sans date, le planning ne montre rien d'utile.`);
  }

  const noOwner = open.filter((t) => !(t.assignees || []).length);
  const teamSize = (p.members || []).length;
  if (teamSize > 1 && noOwner.length >= 2) {
    advice.push(`${noOwner.length} tâches à terminer ne sont affectées à personne : chacune devrait avoir un responsable.`);
  }

  if (p.end && p.end < today && open.length) {
    advice.push(`La date de fin prévue (${p.end}) est dépassée alors que ${open.length} ${plural(open.length, 'tâche reste', 'tâches restent')} à terminer : fixez une nouvelle échéance.`);
  } else if (p.end && open.length) {
    const left = dayNum(p.end) - dayNum(today);
    if (left >= 0 && left <= 7) {
      advice.push(`Il reste ${left} ${plural(left, 'jour', 'jours')} avant la fin prévue et ${open.length} ${plural(open.length, 'tâche', 'tâches')} à terminer : concentrez-vous sur l'essentiel.`);
    }
  }

  // Équilibre entre catégories
  const byCat = (c) => tasks.filter((t) => t.category === c);
  const empty = Object.keys(LABELS).filter((c) => tasks.length && !byCat(c).length);
  if (empty.length) {
    advice.push(`Aucune tâche en ${empty.map((c) => LABELS[c]).join(' ni en ')} : vérifiez que cette phase n'est pas oubliée.`);
  }
  const devDone = byCat('developpement').filter((t) => t.status === 'done').length;
  if (devDone >= 2 && !byCat('tests').length) {
    advice.push('Du développement est terminé mais aucun test n\'est prévu : ajoutez une phase de vérification.');
  }

  if (!(p.criteria || '').trim()) {
    advice.push('Les critères de réussite ne sont pas renseignés (onglet Définition) : ils permettent de savoir quand le projet est terminé.');
  }
  if (!objectives.length) {
    advice.push('Aucun objectif n\'est défini (onglet Définition) : sans objectif, difficile de proposer et de prioriser des tâches.');
  }

  if (tasks.length >= 3 && !open.length) {
    advice.push('Toutes les tâches sont terminées : relisez les critères de réussite, puis clôturez le projet ou ajoutez la suite.');
  }

  // Propositions : un objectif sans tâche correspondante, puis des tâches types pour les catégories vides
  const haystack = tasks.map((t) => norm(`${t.title} ${t.desc || ''}`));
  for (const o of objectives) {
    const key = norm(o);
    if (!key || haystack.some((h) => h.includes(key))) continue;
    propose(o, 'Tâche liée à l\'objectif : « ' + o + ' ».', 'conception');
  }
  for (const c of ['developpement', 'tests', 'conception']) {
    if (tasks.length && byCat(c).length) continue;
    for (const [title, desc] of STARTERS[c]) propose(title, desc, c);
  }
  if (!late.length && !open.length && tasks.length && objectives.length) {
    advice.push('Pensez à une rétrospective : qu\'est-ce qui a bien fonctionné, et que faudrait-il changer la prochaine fois ?');
  }

  return { advice: advice.slice(0, MAX_ADVICE), tasks: proposals };
}
